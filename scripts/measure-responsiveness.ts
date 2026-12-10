/**
 * End-to-end responsiveness benchmark for Pouch user interactions.
 *
 * Measures every user-facing interaction under two profiles:
 * 1. "realistic": simulated browser extension IPC/storage latency + 150ms remote API RTT
 *    with a 500-article local cache (matches real Wallabag/Raindrop/Instapaper usage).
 * 2. "local": simulated browser storage/IPC latency with 0ms remote RTT (Bookmarks / pure local).
 *
 * Each interaction runs in an isolated subprocess so module state never leaks across profiles.
 */
import { performance } from "node:perf_hooks";

export interface Profile {
  name: "realistic" | "local";
  storageLocalReadMs: number;
  storageLocalWriteMs: number;
  storageSyncReadMs: number;
  browserApiMs: number;
  ipcMs: number;
  remoteRttMs: number;
  articleCount: number;
}

export const PROFILES: Record<Profile["name"], Profile> = {
  realistic: {
    name: "realistic",
    storageLocalReadMs: 3,
    storageLocalWriteMs: 4,
    storageSyncReadMs: 5,
    browserApiMs: 2,
    ipcMs: 2,
    remoteRttMs: 150,
    articleCount: 500,
  },
  local: {
    name: "local",
    storageLocalReadMs: 1.5,
    storageLocalWriteMs: 2,
    storageSyncReadMs: 2.5,
    browserApiMs: 1,
    ipcMs: 1,
    remoteRttMs: 0,
    articleCount: 500,
  },
};

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1]! + sorted[mid]!) / 2 : sorted[mid]!;
}

interface FakeElement {
  id: string;
  className: string;
  title: string;
  textContent: string;
  innerHTML: string;
  href: string;
  target: string;
  rel: string;
  disabled: boolean;
  selected: boolean;
  hidden: boolean;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attributes: Record<string, string>;
  children: FakeElement[];
  value: string;
  listeners: Record<string, ((...args: unknown[]) => void)[]>;
  classList: {
    add(...names: string[]): void;
    remove(...names: string[]): void;
    contains(name: string): boolean;
  };
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | undefined;
  appendChild(child: FakeElement): FakeElement;
  addEventListener(type: string, handler: (...args: unknown[]) => void): void;
  closest(selector: string): FakeElement | null;
  focus(): void;
  querySelectorAll(selector: string): FakeElement[];
  querySelector(selector: string): FakeElement | null;
  remove(): void;
}

function makeFakeDom() {
  const elementClasses = new WeakMap<FakeElement, Set<string>>();
  const makeElement = (id = ""): FakeElement => {
    const classSet = new Set<string>();
    const el: FakeElement = {
      id,
      get className() {
        return [...classSet].join(" ");
      },
      set className(value: string) {
        classSet.clear();
        for (const cls of value.split(/\s+/)) {
          if (cls) classSet.add(cls);
        }
      },
      title: "",
      textContent: "",
      get innerHTML() {
        return "";
      },
      set innerHTML(_markup: string) {
        el.children = [];
      },
      href: "",
      target: "",
      rel: "",
      disabled: false,
      selected: false,
      hidden: false,
      style: {},
      dataset: {},
      attributes: {},
      children: [],
      value: "",
      listeners: {},
      classList: {
        add: (...names: string[]) => {
          names.forEach((n) => classSet.add(n));
        },
        remove: (...names: string[]) => {
          names.forEach((n) => classSet.delete(n));
        },
        contains: (name: string) => classSet.has(name),
      },
      setAttribute(name: string, value: string) {
        el.attributes[name] = value;
      },
      getAttribute(name: string) {
        return el.attributes[name];
      },
      appendChild(child: FakeElement) {
        if (child.id === "fragment") {
          el.children.push(...child.children);
          child.children = [];
          return child;
        }
        el.children.push(child);
        return child;
      },
      addEventListener(type: string, handler: (...args: unknown[]) => void) {
        el.listeners[type] = [handler];
      },
      closest: () => null,
      focus: () => {},
      querySelectorAll(selector: string) {
        const className = selector.replace(/^\./, "");
        const walk = (node: FakeElement): FakeElement[] =>
          node.children.flatMap((child) => [
            ...(child.className?.split(" ").includes(className) ||
            child.classList.contains(className)
              ? [child]
              : []),
            ...(child.children ? walk(child) : []),
          ]);
        return walk(el);
      },
      querySelector(selector: string) {
        return el.querySelectorAll(selector)[0] ?? null;
      },
      remove() {},
    };
    elementClasses.set(el, new Set());
    return el;
  };

  const elements = new Map<string, FakeElement>();
  for (const id of [
    "search",
    "articles",
    "prev-page",
    "next-page",
    "page-info",
    "page-select",
    "save-page-button",
    "article-list",
    "empty-message",
    "no-results-message",
    "sr-live",
  ]) {
    elements.set(id, makeElement(id));
  }
  const pagination = makeElement("pagination");
  pagination.className = "pagination";

  let domReadyHandler: (() => void | Promise<void>) | undefined;
  let bodyClickHandler: ((event: MouseEvent) => void) | undefined;

  const doc = {
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: (selector: string) => {
      if (selector === ".pagination") return pagination;
      if (selector === ".delete-button.is-arming") {
        return (
          elements
            .get("articles")
            ?.querySelectorAll(".delete-button")
            .find((b) => b.classList.contains("is-arming")) ?? null
        );
      }
      return null;
    },
    querySelectorAll: () => [...elements.values()],
    createElement: () => makeElement(),
    createTextNode: (text: string) => ({ text }),
    createDocumentFragment: () => makeElement("fragment"),
    addEventListener: (_: string, handler: () => void | Promise<void>) => {
      domReadyHandler = handler;
    },
    body: {
      addEventListener: (_: string, handler: (event: MouseEvent) => void) => {
        bodyClickHandler = handler;
      },
    },
  };

  const click = (target: FakeElement) => {
    bodyClickHandler?.({
      target,
      preventDefault: () => {},
      stopPropagation: () => {},
    } as unknown as MouseEvent);
  };

  return {
    doc,
    elements,
    el: (id: string) => elements.get(id)!,
    click,
    runDomReady: () => domReadyHandler?.(),
    resetDom: () => {
      for (const element of elements.values()) {
        element.title = "";
        element.textContent = "";
        element.innerHTML = "";
        element.disabled = false;
        element.selected = false;
        element.style = {};
        element.dataset = {};
        element.attributes = {};
        element.children = [];
        element.value = "";
        element.classList.remove("saved", "is-busy", "is-loading", "is-arming");
      }
    },
  };
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const start = performance.now();
  while (!condition()) {
    if (performance.now() - start > timeoutMs) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await sleep(1);
  }
}

async function runWorkerProfile(profile: Profile): Promise<Record<string, number>> {
  const { getAccountStorageKeys } = await import("../src/background/articles-repository");

  const wallabagSettings = {
    backend: "wallabag" as const,
    logLevel: 3,
    normalizeOnSave: false,
    normalizeOnCompare: false,
    apiConfig: {
      url: "https://wallabag.example.com",
      clientId: "cid",
      clientSecret: "secret",
      username: "user",
      password: "pass",
    },
  };
  const bookmarksSettings = {
    backend: "bookmarks" as const,
    logLevel: 3,
    normalizeOnSave: false,
    normalizeOnCompare: false,
    apiConfig: {},
  };
  const activeSettings = profile.name === "realistic" ? wallabagSettings : bookmarksSettings;
  const keys = getAccountStorageKeys(activeSettings);

  const initialArticles = Array.from({ length: profile.articleCount }, (_, i) => ({
    id: profile.name === "realistic" ? String(1000 + i) : `bm-${1000 + i}`,
    title:
      i === 42
        ? "Unique Rust Async Deep Dive Guide"
        : `Saved Article Number ${i} about Web Performance`,
    url: `https://articles.example.com/post-${i}`,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
  }));

  const syncStore: Record<string, unknown> = { ...activeSettings };
  const localStore: Record<string, unknown> = {
    [keys.articles]: initialArticles,
    filter_list_url_cleaning_rules: [
      { pattern: "*", params: ["utm_source", "utm_medium"], scope: "url" },
    ],
    filter_list_url_cleaning_rules_version: "1.2",
    filter_list_cache_expiry: Date.now() + 86_400_000,
    api_tokens:
      profile.name === "realistic"
        ? [
            [
              "wallabag",
              {
                accessToken: "valid-token",
                refreshToken: "valid-refresh",
                tokenType: "Bearer",
                expiresAt: Date.now() + 3_600_000,
                issuedAt: Date.now(),
                refreshCount: 0,
                serviceName: "wallabag",
              },
            ],
          ]
        : [],
  };

  type RuntimeListener = (
    message: unknown,
    sender: unknown,
    sendResponse: (r?: unknown) => void,
  ) => boolean | undefined;
  const runtimeListeners: RuntimeListener[] = [];
  let pageActionClickListener: ((tab: Record<string, unknown>) => void) | undefined;
  let tabActivatedListener: ((info: { tabId: number }) => void) | undefined;
  let menuClickListener:
    | ((info: { menuItemId: string; linkUrl?: string }, tab?: Record<string, unknown>) => void)
    | undefined;

  let activeTab = {
    id: 10,
    url: "https://fresh-page.example.com/article-to-save",
    title: "Fresh Page To Save",
    active: true,
    windowId: 1,
  };
  const tabsById = new Map<number, typeof activeTab>([
    [10, activeTab],
    [
      11,
      {
        id: 11,
        url: "https://articles.example.com/post-42",
        title: "Unique Rust Async Deep Dive Guide",
        active: true,
        windowId: 1,
      },
    ],
  ]);

  const pageActionState = new Map<number, { icon?: string; title?: string; shown?: boolean }>();
  let lastMenuTitle = "";
  let remoteIdSeq = 90000;

  const dispatchRuntimeMessage = async (message: unknown): Promise<unknown> => {
    await sleep(profile.ipcMs);
    return new Promise((resolve) => {
      let responded = false;
      for (const listener of runtimeListeners) {
        const res = listener(message, {}, (resp) => {
          if (!responded) {
            responded = true;
            void sleep(profile.ipcMs).then(() => resolve(resp));
          }
        });
        if (res === true) return;
      }
      if (!responded) resolve(undefined);
    });
  };

  const dom = makeFakeDom();

  Object.assign(globalThis, {
    document: dom.doc,
    browser: {
      runtime: {
        getURL: (p: string) => p,
        onMessage: { addListener: (l: RuntimeListener) => runtimeListeners.push(l) },
        onMessageExternal: { addListener: () => {} },
        sendMessage: (message: unknown) => dispatchRuntimeMessage(message),
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
        openOptionsPage: async () => {},
      },
      storage: {
        sync: {
          get: async (names: string | string[]) => {
            await sleep(profile.storageSyncReadMs);
            const list = typeof names === "string" ? [names] : names;
            const out: Record<string, unknown> = {};
            for (const k of list) if (k in syncStore) out[k] = syncStore[k];
            return out;
          },
          set: async (v: Record<string, unknown>) => {
            await sleep(profile.storageSyncReadMs);
            Object.assign(syncStore, v);
          },
        },
        local: {
          get: async (names: string | string[] | null) => {
            await sleep(profile.storageLocalReadMs);
            if (names === null) return { ...localStore };
            const list = typeof names === "string" ? [names] : names;
            const out: Record<string, unknown> = {};
            for (const k of list) if (k in localStore) out[k] = localStore[k];
            return out;
          },
          set: async (v: Record<string, unknown>) => {
            await sleep(profile.storageLocalWriteMs);
            Object.assign(localStore, v);
          },
          remove: async (names: string | string[]) => {
            await sleep(profile.storageLocalWriteMs);
            for (const k of typeof names === "string" ? [names] : names) delete localStore[k];
          },
        },
        onChanged: { addListener: () => {} },
      },
      bookmarks: {
        getTree: async () => {
          await sleep(profile.browserApiMs);
          return [{ id: "folder-1", title: "Pouch", children: [] }];
        },
        getChildren: async () => {
          await sleep(profile.browserApiMs);
          return initialArticles.map((a) => ({
            id: a.id,
            title: a.title,
            url: a.url,
            dateAdded: Date.parse(a.created_at),
          }));
        },
        create: async (details: { title?: string; url?: string }) => {
          await sleep(profile.remoteRttMs + profile.browserApiMs);
          return {
            id: `bm-${++remoteIdSeq}`,
            title: details.title ?? "",
            url: details.url ?? "",
            dateAdded: Date.now(),
          };
        },
        remove: async () => {
          await sleep(profile.remoteRttMs + profile.browserApiMs);
        },
      },
      alarms: {
        clear: async () => {
          await sleep(profile.browserApiMs);
        },
        create: async () => {
          await sleep(profile.browserApiMs);
        },
        get: async () => undefined,
        onAlarm: { addListener: () => {} },
      },
      contextMenus: {
        create: (_d: unknown, cb?: () => void) => {
          cb?.();
          return "m";
        },
        update: async (_id: string, props: { title?: string }) => {
          await sleep(profile.browserApiMs);
          if (props.title) lastMenuTitle = props.title;
        },
        onClicked: {
          addListener: (l: typeof menuClickListener) => {
            menuClickListener = l;
          },
        },
        removeAll: async () => {},
      },
      idle: { queryState: async () => "active" },
      action: { setBadgeText: async () => {}, setTitle: async () => {} },
      pageAction: {
        onClicked: {
          addListener: (l: typeof pageActionClickListener) => {
            pageActionClickListener = l;
          },
        },
        setIcon: async (details: { tabId: number; path: string }) => {
          await sleep(profile.browserApiMs);
          const prev = pageActionState.get(details.tabId) ?? {};
          pageActionState.set(details.tabId, { ...prev, icon: details.path });
        },
        setTitle: async (details: { tabId: number; title: string }) => {
          await sleep(profile.browserApiMs);
          const prev = pageActionState.get(details.tabId) ?? {};
          pageActionState.set(details.tabId, { ...prev, title: details.title });
        },
        show: async (tabId: number) => {
          await sleep(profile.browserApiMs);
          const prev = pageActionState.get(tabId) ?? {};
          pageActionState.set(tabId, { ...prev, shown: true });
        },
        hide: async () => {},
      },
      commands: { onCommand: { addListener: () => {} } },
      notifications: { create: async () => {}, onClicked: { addListener: () => {} } },
      permissions: {
        onRemoved: { addListener: () => {} },
        contains: async () => {
          await sleep(profile.browserApiMs);
          return true;
        },
      },
      windows: {
        WINDOW_ID_NONE: -1,
        get: async (id: number) => {
          await sleep(profile.browserApiMs);
          return { id, focused: true };
        },
        onFocusChanged: { addListener: () => {} },
      },
      tabs: {
        query: async () => {
          await sleep(profile.browserApiMs);
          return [activeTab];
        },
        get: async (tabId: number) => {
          await sleep(profile.browserApiMs);
          return tabsById.get(tabId) ?? activeTab;
        },
        onUpdated: { addListener: () => {} },
        onActivated: {
          addListener: (l: typeof tabActivatedListener) => {
            tabActivatedListener = l;
          },
        },
      },
    },
    fetch: (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/oauth/v2/token")) {
        await sleep(profile.remoteRttMs);
        return new Response(
          JSON.stringify({ access_token: "tok", refresh_token: "ref", expires_in: 3600 }),
          { status: 200 },
        );
      }
      if (init?.method === "POST") {
        await sleep(profile.remoteRttMs);
        const body = JSON.parse(String(init.body || "{}")) as { url?: string; title?: string };
        return new Response(
          JSON.stringify({
            id: ++remoteIdSeq,
            url: body.url ?? "https://example.com/",
            title: body.title ?? "Saved",
            created_at: new Date().toISOString(),
          }),
          { status: 200 },
        );
      }
      if (init?.method === "DELETE") {
        await sleep(profile.remoteRttMs);
        return new Response(null, { status: 204 });
      }
      await sleep(profile.remoteRttMs);
      return new Response(
        JSON.stringify({
          _embedded: {
            items: initialArticles.map((a) => ({
              id: Number(a.id),
              title: a.title,
              url: a.url,
              created_at: a.created_at,
            })),
          },
          limit: 500,
          page: 1,
          pages: 1,
          total: initialArticles.length,
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });

  // 1. Cold background startup + first getArticles
  const coldStart = performance.now();
  await import("../src/background/background.ts");
  await dispatchRuntimeMessage({ type: "getArticles", payload: { page: 1, perPage: 10 } });
  const coldStartupMs = performance.now() - coldStart;

  // Import popup once (it binds DOMContentLoaded listener)
  await import("../src/popup/popup.ts");

  // 2. Popup open -> articles rendered AND save button interactive
  const popupOpenSamples: number[] = [];
  for (let i = 0; i < 5; i++) {
    dom.resetDom();
    const t0 = performance.now();
    await dom.runDomReady();
    await waitFor(
      () => dom.el("articles").children.length === 10 && !dom.el("save-page-button").disabled,
      "popup ready",
    );
    popupOpenSamples.push(performance.now() - t0);
  }

  // 3. Popup: Save current page (+ click -> button shows saved ✓ + article in list + enabled)
  const popupSaveSamples: number[] = [];
  const popupRemoveSamples: number[] = [];
  for (let i = 0; i < 3; i++) {
    activeTab = {
      id: 10,
      url: `https://fresh-page.example.com/save-bench-${i}`,
      title: `Bench Save ${i}`,
      active: true,
      windowId: 1,
    };
    tabsById.set(10, activeTab);
    dom.resetDom();
    await dom.runDomReady();
    await waitFor(() => !dom.el("save-page-button").disabled, "save button ready");

    const tSave = performance.now();
    dom.click(dom.el("save-page-button"));
    await waitFor(
      () =>
        dom.el("save-page-button").classList.contains("saved") &&
        !dom.el("save-page-button").disabled,
      "popup save complete",
    );
    popupSaveSamples.push(performance.now() - tSave);

    // Wait briefly so any background remote save settles before measuring remove
    await sleep(profile.remoteRttMs + 30);

    // 4. Popup: Remove current page (✓ click -> button shows unsaved + and enabled)
    const tRemove = performance.now();
    dom.click(dom.el("save-page-button"));
    await waitFor(
      () =>
        !dom.el("save-page-button").classList.contains("saved") &&
        !dom.el("save-page-button").disabled,
      "popup remove complete",
    );
    popupRemoveSamples.push(performance.now() - tRemove);

    await sleep(profile.remoteRttMs + 30);
  }

  // 5. Popup: Delete row (confirm click -> row removed from DOM)
  const popupRowDeleteSamples: number[] = [];
  dom.resetDom();
  await dom.runDomReady();
  await waitFor(() => dom.el("articles").children.length === 10, "articles loaded for delete");
  for (let i = 0; i < 3; i++) {
    const firstDeleteBtn = dom.el("articles").querySelectorAll(".delete-button")[0]!;
    const deletingId = firstDeleteBtn.dataset.articleId;
    // Arm click
    dom.click(firstDeleteBtn);
    const tDel = performance.now();
    // Confirm click
    dom.click(firstDeleteBtn);
    await waitFor(
      () =>
        dom
          .el("articles")
          .querySelectorAll(".delete-button")
          .every((b) => b.dataset.articleId !== deletingId),
      "row deleted",
    );
    popupRowDeleteSamples.push(performance.now() - tDel);
    await sleep(profile.remoteRttMs + 30);
  }

  // 6. Popup: Search (input event -> filtered results rendered)
  const popupSearchSamples: number[] = [];
  const searchEl = dom.el("search");
  for (let i = 0; i < 3; i++) {
    searchEl.value = i % 2 === 0 ? "Unique Rust Async" : "Deep Dive Guide";
    const tSearch = performance.now();
    searchEl.listeners.input?.[0]?.();
    await waitFor(
      () => dom.el("articles").children.length === 1,
      "search filtered to 1 result",
    );
    popupSearchSamples.push(performance.now() - tSearch);

    searchEl.value = "";
    searchEl.listeners.input?.[0]?.();
    await waitFor(() => dom.el("articles").children.length === 10, "search cleared");
  }

  // 7. Popup: Paginate (click next-page -> page 2 rendered)
  const popupPaginateSamples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const targetBtn = i % 2 === 0 ? dom.el("next-page") : dom.el("prev-page");
    const firstBefore = dom.el("articles").querySelectorAll(".delete-button")[0]?.dataset.articleId;
    const tPage = performance.now();
    dom.click(targetBtn);
    await waitFor(
      () =>
        dom.el("articles").querySelectorAll(".delete-button")[0]?.dataset.articleId !== firstBefore,
      "page changed",
    );
    popupPaginateSamples.push(performance.now() - tPage);
  }

  // 8 & 9. Page Action: Save page & Remove page (click -> icon + title + menu updated)
  const pageActionSaveSamples: number[] = [];
  const pageActionRemoveSamples: number[] = [];
  for (let i = 0; i < 3; i++) {
    const tab = {
      id: 10,
      url: `https://page-action.example.com/post-${i}`,
      title: `PA Post ${i}`,
      active: true,
      windowId: 1,
    };
    tabsById.set(10, tab);
    activeTab = tab;
    pageActionState.delete(10);
    lastMenuTitle = "";

    const tPaSave = performance.now();
    pageActionClickListener?.(tab);
    await waitFor(
      () =>
        pageActionState.get(10)?.title === "Article saved" && lastMenuTitle === "Remove page",
      "page action save UI",
    );
    pageActionSaveSamples.push(performance.now() - tPaSave);
    await sleep(profile.remoteRttMs + 30);

    const tPaRemove = performance.now();
    pageActionClickListener?.(tab);
    await waitFor(
      () =>
        pageActionState.get(10)?.title === "Save to Pouch" && lastMenuTitle === "Save page",
      "page action remove UI",
    );
    pageActionRemoveSamples.push(performance.now() - tPaRemove);
    await sleep(profile.remoteRttMs + 30);
  }

  // 10. Context Menu: Save link (click -> article visible in local cache & tab UI updated)
  const saveLinkSamples: number[] = [];
  for (let i = 0; i < 3; i++) {
    const linkUrl = `https://linked.example.com/ref-${i}`;
    const tLink = performance.now();
    menuClickListener?.({ menuItemId: "save-link", linkUrl }, activeTab);
    await waitFor(() => {
      const list = (localStore[keys.articles] as Array<{ url: string }>) ?? [];
      return list.some((a) => a.url === linkUrl);
    }, "save-link in local cache");
    saveLinkSamples.push(performance.now() - tLink);
    await sleep(profile.remoteRttMs + 30);
  }

  // 11. Tab switch UI refresh (onActivated -> icon + title + menu updated)
  const tabSwitchSamples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const tabId = i % 2 === 0 ? 11 : 10;
    const expectedTitle = tabId === 11 ? "Article saved" : "Save to Pouch";
    pageActionState.delete(tabId);
    const tTab = performance.now();
    tabActivatedListener?.({ tabId });
    await waitFor(
      () => pageActionState.get(tabId)?.title === expectedTitle,
      "tab switch UI updated",
    );
    tabSwitchSamples.push(performance.now() - tTab);
  }

  return {
    coldStartupMs,
    popupOpenMs: median(popupOpenSamples),
    popupSaveMs: median(popupSaveSamples),
    popupRemoveMs: median(popupRemoveSamples),
    popupRowDeleteMs: median(popupRowDeleteSamples),
    popupSearchMs: median(popupSearchSamples),
    popupPaginateMs: median(popupPaginateSamples),
    pageActionSaveMs: median(pageActionSaveSamples),
    pageActionRemoveMs: median(pageActionRemoveSamples),
    contextSaveLinkMs: median(saveLinkSamples),
    tabSwitchUiMs: median(tabSwitchSamples),
  };
}

async function runQuickActionsProfile(profile: Profile): Promise<Record<string, number>> {
  let actionClickListener: ((tab: { id?: number }) => void) | undefined;
  const tabState = new Map<number, { icon?: unknown; title?: string; enabled?: boolean }>();

  let onToggleMessage: ((msg: unknown) => Promise<void>) | undefined;
  let externalListener:
    | ((msg: unknown, sender: { id: string }, sendResponse: (r?: unknown) => void) => boolean)
    | undefined;

  Object.assign(globalThis, {
    browser: {
      action: {
        disable: async (tabId?: number) => {
          await sleep(profile.browserApiMs);
          if (tabId !== undefined) {
            tabState.set(tabId, { ...(tabState.get(tabId) ?? {}), enabled: false });
          }
        },
        enable: async (tabId?: number) => {
          await sleep(profile.browserApiMs);
          if (tabId !== undefined) {
            tabState.set(tabId, { ...(tabState.get(tabId) ?? {}), enabled: true });
          }
        },
        setBadgeText: async () => {
          await sleep(profile.browserApiMs);
        },
        setTitle: async (details: { tabId?: number; title: string }) => {
          await sleep(profile.browserApiMs);
          if (details.tabId !== undefined) {
            tabState.set(details.tabId, { ...(tabState.get(details.tabId) ?? {}), title: details.title });
          }
        },
        setIcon: async (details: { tabId?: number; path: unknown }) => {
          await sleep(profile.browserApiMs);
          if (details.tabId !== undefined) {
            tabState.set(details.tabId, { ...(tabState.get(details.tabId) ?? {}), icon: details.path });
          }
        },
        onClicked: {
          addListener: (l: typeof actionClickListener) => {
            actionClickListener = l;
          },
        },
      },
      tabs: {
        query: async () => [],
        onRemoved: { addListener: () => {} },
      },
      runtime: {
        sendMessage: async (_target: string, msg: unknown) => {
          await sleep(profile.ipcMs);
          await onToggleMessage?.(msg);
        },
        onMessageExternal: {
          addListener: (l: typeof externalListener) => {
            externalListener = l;
          },
        },
        onInstalled: { addListener: () => {} },
        onStartup: { addListener: () => {} },
      },
    },
  });

  const { POUCH_ID } = await import("../src/utils/chromium");
  await import("../src/quick-actions/background.ts");

  const sendExternal = (msg: unknown) =>
    new Promise<void>((resolve) => {
      externalListener?.(msg, { id: POUCH_ID }, () => resolve());
    });

  // Prime tab 5 as unsaved
  await sendExternal({ type: "pageState", tabId: 5, saved: false });

  // Measure pageState render latency
  const renderSamples: number[] = [];
  for (let i = 0; i < 5; i++) {
    const saved = i % 2 === 0;
    const expectedTitle = saved ? "Article saved" : "Save to Pouch";
    const t0 = performance.now();
    await sendExternal({ type: "pageState", tabId: 5, saved });
    await waitFor(() => tabState.get(5)?.title === expectedTitle, "quick action render");
    renderSamples.push(performance.now() - t0);
  }

  // Measure Quick Action click -> UI reflects toggled state
  // (Simulates Pouch taking remoteRttMs if non-optimistic, or fast optimistic response)
  const clickSamples: number[] = [];
  let saved = false;
  await sendExternal({ type: "pageState", tabId: 5, saved });
  onToggleMessage = async (msg) => {
    if ((msg as { type?: string })?.type === "togglePage") {
      // Simulate background reply after IPC + remote (or fast local) work
      await sleep(profile.remoteRttMs + profile.storageLocalWriteMs);
      saved = !saved;
      void sendExternal({ type: "pageState", tabId: 5, saved });
    }
  };
  for (let i = 0; i < 3; i++) {
    const nextExpected = !saved ? "Article saved" : "Save to Pouch";
    const t0 = performance.now();
    actionClickListener?.({ id: 5 });
    await waitFor(() => tabState.get(5)?.title === nextExpected, "quick action click toggled");
    clickSamples.push(performance.now() - t0);
    await sleep(profile.remoteRttMs + 30);
  }

  return {
    quickActionRenderMs: median(renderSamples),
    quickActionClickMs: median(clickSamples),
  };
}

if (process.argv[2] === "--worker") {
  const mode = process.argv[3] as Profile["name"];
  const kind = process.argv[4] as "main" | "quick";
  const profile = PROFILES[mode];
  const metrics =
    kind === "quick" ? await runQuickActionsProfile(profile) : await runWorkerProfile(profile);
  console.log(JSON.stringify(metrics));
  process.exit(0);
}

// Parent runner
const saveBaselinePath = process.argv.includes("--save-baseline")
  ? process.argv[process.argv.indexOf("--save-baseline") + 1]
  : undefined;
const comparePath = process.argv.includes("--compare")
  ? process.argv[process.argv.indexOf("--compare") + 1]
  : undefined;

function spawnWorker(mode: Profile["name"], kind: "main" | "quick"): Record<string, number> {
  const res = Bun.spawnSync(
    [process.execPath, import.meta.filename, "--worker", mode, kind],
    {
      cwd: process.cwd(),
      env: { ...process.env, POUCH_TARGET: kind === "quick" ? "chromium" : "firefox" },
      timeout: 60_000,
    },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `Worker ${mode}/${kind} failed (exit ${res.exitCode}):\n${res.stderr.toString()}\n${res.stdout.toString()}`,
    );
  }
  const lines = res.stdout.toString().trim().split("\n");
  return JSON.parse(lines.at(-1)!) as Record<string, number>;
}

const results: Record<string, Record<string, number>> = {};
for (const mode of ["realistic", "local"] as const) {
  const mainMetrics = spawnWorker(mode, "main");
  const quickMetrics = spawnWorker(mode, "quick");
  results[mode] = { ...mainMetrics, ...quickMetrics };
}

if (saveBaselinePath) {
  await Bun.write(saveBaselinePath, JSON.stringify(results, null, 2) + "\n");
  console.log(`Saved baseline to ${saveBaselinePath}`);
}

let baseline: Record<string, Record<string, number>> | undefined;
if (comparePath && (await Bun.file(comparePath).exists())) {
  baseline = (await Bun.file(comparePath).json()) as Record<string, Record<string, number>>;
}

for (const mode of ["realistic", "local"] as const) {
  console.log(`\n=== Profile: ${mode} ===`);
  const rowMetrics = results[mode]!;
  const baseMetrics = baseline?.[mode];
  for (const [key, value] of Object.entries(rowMetrics)) {
    const cur = value.toFixed(1).padStart(7);
    if (baseMetrics && key in baseMetrics) {
      const base = baseMetrics[key]!;
      const pct = ((base - value) / base) * 100;
      const mark = pct >= 50 ? "PASS >=50%" : "NEED >=50%";
      console.log(
        `  ${key.padEnd(22)} ${base.toFixed(1).padStart(7)} ms -> ${cur} ms  (${pct >= 0 ? "-" : "+"}${Math.abs(pct).toFixed(1)}%)  [${mark}]`,
      );
    } else {
      console.log(`  ${key.padEnd(22)} ${cur} ms`);
    }
  }
}
