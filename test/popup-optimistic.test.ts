import { beforeEach, expect, test } from "bun:test";
import type { Article } from "../src/types/common";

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
  prepend(child: FakeElement): void;
  remove(): void;
  addEventListener(type: string, handler: (...args: unknown[]) => void): void;
  closest(): null;
  focus(): void;
  querySelectorAll(selector: string): FakeElement[];
  querySelector(selector: string): FakeElement | null;
}

function makeElement(id = ""): FakeElement {
  const classes = new Set<string>();
  const el: FakeElement = {
    id,
    get className() {
      return [...classes].join(" ");
    },
    set className(val: string) {
      classes.clear();
      for (const c of val.split(/\s+/)) if (c) classes.add(c);
    },
    title: "",
    textContent: "",
    get innerHTML() {
      return "";
    },
    set innerHTML(_v: string) {
      el.children = [];
    },
    href: "",
    target: "",
    rel: "",
    disabled: false,
    selected: false,
    style: {},
    dataset: {},
    attributes: {},
    children: [],
    value: "",
    listeners: {},
    classList: {
      add: (...names: string[]) => names.forEach((n) => classes.add(n)),
      remove: (...names: string[]) => names.forEach((n) => classes.delete(n)),
      contains: (name: string) => classes.has(name),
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
    prepend(child: FakeElement) {
      el.children.unshift(child);
    },
    remove() {
      for (const parent of elements.values()) {
        const idx = parent.children.indexOf(el);
        if (idx >= 0) parent.children.splice(idx, 1);
      }
    },
    addEventListener(type: string, handler: (...args: unknown[]) => void) {
      el.listeners[type] = [handler];
    },
    closest: () => null,
    focus: () => {},
    querySelectorAll(selector: string) {
      const attrMatch = selector.match(/^\.([^[]+)\[data-article-id="([^"]+)"\]$/);
      const className = attrMatch ? attrMatch[1]! : selector.replace(/^\./, "");
      const targetId = attrMatch?.[2];
      const walk = (node: FakeElement): FakeElement[] =>
        (node.children ?? []).flatMap((child) => {
          const matchesClass = child.classList?.contains(className) ?? false;
          const matchesAttr = targetId === undefined || child.dataset?.articleId === targetId;
          return [...(matchesClass && matchesAttr ? [child] : []), ...walk(child)];
        });
      return walk(el);
    },
    querySelector(selector: string) {
      return el.querySelectorAll(selector)[0] ?? null;
    },
  };
  return el;
}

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
const runtimeListeners: ((
  msg: unknown,
  sender: unknown,
  sendResponse: (r?: unknown) => void,
) => unknown)[] = [];
let sentMessages: Record<string, unknown>[] = [];
let activeTab: Record<string, unknown> = {
  id: 1,
  url: "https://example.com/fresh",
  title: "Fresh Page",
};
let handleMessage: (msg: Record<string, unknown>) => Promise<unknown>;
let storedPreview: unknown;
let previewRead: Promise<void> = Promise.resolve();

Object.assign(globalThis, {
  CSS: { escape: (s: string) => s },
  document: {
    getElementById: (id: string) => elements.get(id) ?? null,
    querySelector: (selector: string) => (selector === ".pagination" ? pagination : null),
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
  },
  browser: {
    tabs: { query: async () => [activeTab] },
    storage: {
      local: {
        get: async () => {
          await previewRead;
          return { popupPreview: storedPreview };
        },
      },
    },
    runtime: {
      onMessage: {
        addListener: (l: (typeof runtimeListeners)[number]) => runtimeListeners.push(l),
      },
      sendMessage: (msg: Record<string, unknown>) => {
        sentMessages.push(msg);
        return handleMessage(msg);
      },
      openOptionsPage: async () => {},
    },
  },
});

await import("../src/popup/popup");

const el = (id: string) => elements.get(id)!;
const click = (target: FakeElement) =>
  bodyClickHandler?.({
    target,
    preventDefault: () => {},
    stopPropagation: () => {},
  } as unknown as MouseEvent);

const sampleArticles: Article[] = Array.from({ length: 15 }, (_, i) => ({
  id: String(100 - i),
  title: i === 2 ? "Special Search Target" : `Article ${i}`,
  url: `https://example.com/a-${i}`,
  created_at: new Date(Date.UTC(2026, 0, 20 - i)).toISOString(),
}));

beforeEach(() => {
  sentMessages = [];
  storedPreview = undefined;
  previewRead = Promise.resolve();
  activeTab = { id: 1, url: "https://example.com/fresh", title: "Fresh Page" };
  for (const element of elements.values()) {
    element.title = "";
    element.textContent = "";
    element.innerHTML = "";
    element.disabled = false;
    element.style = {};
    element.dataset = {};
    element.attributes = {};
    element.children = [];
    element.value = "";
    element.classList.remove("saved", "is-busy", "is-loading", "is-arming");
  }
  handleMessage = async (msg) => {
    if (msg.type === "getPopupState") {
      return { diagnostic: null, articles: [...sampleArticles], normalizeOnCompare: false };
    }
    if (msg.type === "saveArticle") {
      return {
        id: "pending:1",
        title: "Fresh Page",
        url: "https://example.com/fresh",
        created_at: new Date().toISOString(),
      };
    }
    return { success: true };
  };
});

test("popup bootstraps in a single getPopupState IPC and runs search and pagination locally with zero IPC", async () => {
  await domReadyHandler?.();
  expect(sentMessages.map((m) => m.type)).toEqual(["getPopupState"]);
  expect(el("articles").children).toHaveLength(10);
  expect(el("save-page-button").disabled).toBe(false);
  expect(el("save-page-button").textContent).toBe("+");

  // Search runs immediately with zero IPC calls.
  sentMessages = [];
  el("search").value = "Special Search";
  el("search").listeners.input?.[0]?.();
  expect(el("articles").children).toHaveLength(1);
  expect(sentMessages).toEqual([]);

  // Clear search & paginate to page 2 with zero IPC calls.
  el("search").value = "";
  el("search").listeners.input?.[0]?.();
  expect(el("articles").children).toHaveLength(10);
  click(el("next-page"));
  expect(el("articles").children).toHaveLength(5);
  expect(sentMessages).toEqual([]);
});

test("popup optimistically saves, shows local status on saveDeferred, reconciles ID, and rolls back failed deletes", async () => {
  await domReadyHandler?.();

  // Click save -> immediately saved in UI before saveArticle resolves!
  let resolveSave!: (v: unknown) => void;
  handleMessage = async (msg) => {
    if (msg.type === "saveArticle") {
      return new Promise((r) => {
        resolveSave = r;
      });
    }
    return { success: true };
  };

  click(el("save-page-button"));
  expect(el("save-page-button").classList.contains("saved")).toBe(true);
  expect(el("save-page-button").textContent).toBe("✓");
  expect(el("articles").querySelectorAll(".delete-button")[0]?.dataset.articleId).toMatch(
    /^local-pending:/,
  );

  // Background responds with pending:1 -> button dataset updates.
  resolveSave({
    id: "pending:1",
    title: "Fresh Page",
    url: "https://example.com/fresh",
    created_at: new Date().toISOString(),
  });
  await new Promise((r) => setTimeout(r, 10));
  expect(el("articles").querySelectorAll(".delete-button")[0]?.dataset.articleId).toBe("pending:1");

  // Background defers save transiently -> keeps article saved locally with "Local" badge, no error banner.
  let ack: unknown;
  for (const l of runtimeListeners) {
    l(
      {
        type: "saveDeferred",
        optimisticId: "pending:1",
        needsAttention: false,
        error: "The server could not be reached.",
      },
      {},
      (resp) => {
        ack = resp;
      },
    );
  }
  expect(ack).toEqual({ handled: true });
  expect(el("save-page-button").classList.contains("saved")).toBe(true);
  expect(el("articles").querySelector(".local-badge")?.textContent).toBe("Local");
  expect(el("article-list").querySelector(".error-banner")).toBeNull();

  // Permanent error -> keeps article saved locally, shows "Sync needed" badge and non-destructive banner.
  for (const l of runtimeListeners) {
    l(
      {
        type: "saveDeferred",
        optimisticId: "pending:1",
        needsAttention: true,
        error: "The server did not accept your login details. Check them in Pouch settings.",
      },
      {},
      () => {},
    );
  }
  expect(el("save-page-button").classList.contains("saved")).toBe(true);
  expect(el("articles").querySelector(".local-badge-attention")?.textContent).toBe("Sync needed");
  expect(el("article-list").querySelector(".error-banner")).not.toBeNull();

  // Background broadcasts reconciledSave -> badge disappears and button dataset updates to 4242.
  for (const l of runtimeListeners) {
    l(
      {
        type: "cacheUpdated",
        event: {
          type: "reconciledSave",
          optimisticId: "pending:1",
          article: {
            id: "4242",
            title: "Fresh Page",
            url: "https://example.com/fresh",
            created_at: new Date().toISOString(),
          },
        },
      },
      {},
      () => {},
    );
  }
  expect(el("articles").querySelector(".local-badge")).toBeNull();
  expect(el("articles").querySelectorAll(".delete-button")[0]?.dataset.articleId).toBe("4242");

  // Failed delete rolls back -> restores article, flips button back to ✓, shows banner, replies { handled: true }.
  click(el("save-page-button"));
  expect(el("save-page-button").classList.contains("saved")).toBe(false);
  ack = undefined;
  for (const l of runtimeListeners) {
    l(
      {
        type: "mutationRollback",
        operation: "delete",
        article: {
          id: "4242",
          title: "Fresh Page",
          url: "https://example.com/fresh",
          created_at: new Date().toISOString(),
        },
        error: "The server could not be reached.",
      },
      {},
      (resp) => {
        ack = resp;
      },
    );
  }
  expect(ack).toEqual({ handled: true });
  expect(el("save-page-button").classList.contains("saved")).toBe(true);
  expect(el("save-page-button").textContent).toBe("✓");
  expect(el("article-list").querySelector(".error-banner")).not.toBeNull();
});

test("popup draws the stored first page while the background wakes, then the background's answer", async () => {
  storedPreview = {
    account: "articles:x",
    articles: sampleArticles.slice(0, 10).map((a) => ({ ...a, title: `Stored ${a.title}` })),
    total: 15,
    pendingSaves: {},
  };
  let answer!: (state: unknown) => void;
  handleMessage = (msg) =>
    msg.type === "getPopupState" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve();
  const ready = domReadyHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(el("articles").children).toHaveLength(10);
  expect(el("page-info").textContent).toBe("of 2");
  expect(el("save-page-button").disabled).toBe(true);

  answer({ diagnostic: null, articles: [...sampleArticles], normalizeOnCompare: false });
  await ready;
  expect(el("articles").children).toHaveLength(10);
  expect(JSON.stringify(el("articles").children[0])).not.toContain("Stored");
  expect(el("save-page-button").disabled).toBe(false);
});

test("the stored first page ignores deletes until the background answers", async () => {
  storedPreview = {
    account: "articles:x",
    articles: sampleArticles.slice(0, 10),
    total: 15,
    pendingSaves: {},
  };
  let answer!: (state: unknown) => void;
  handleMessage = (msg) =>
    msg.type === "getPopupState"
      ? new Promise((resolve) => (answer = resolve))
      : Promise.resolve({ success: true });
  const ready = domReadyHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const previewButton = el("articles").querySelectorAll(".delete-button")[0]!;
  click(previewButton);
  click(previewButton);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(sentMessages.map((m) => m.type)).toEqual(["getPopupState"]);

  answer({ diagnostic: null, articles: [...sampleArticles], normalizeOnCompare: false });
  await ready;
  const button = el("articles").querySelectorAll(".delete-button")[0]!;
  click(button);
  click(button);
  expect(sentMessages.map((m) => m.type)).toEqual(["getPopupState", "deleteArticle"]);
});

test("a page asked for before the background answered can't replace a later search", async () => {
  storedPreview = {
    account: "articles:x",
    articles: sampleArticles.slice(0, 10),
    total: 15,
    pendingSaves: {},
  };
  let answer!: (state: unknown) => void;
  let pageAnswer!: (page: unknown) => void;
  handleMessage = (msg) =>
    new Promise((resolve) => {
      if (msg.type === "getPopupState") answer = resolve;
      else if (msg.type === "getArticles") pageAnswer = resolve;
      else resolve(undefined);
    });
  const ready = domReadyHandler?.();
  await new Promise((resolve) => setTimeout(resolve, 0));
  click(el("next-page"));
  expect(sentMessages.map((m) => m.type)).toEqual(["getPopupState", "getArticles"]);

  answer({ diagnostic: null, articles: [...sampleArticles], normalizeOnCompare: false });
  await ready;
  el("search").value = "Special Search";
  el("search").listeners.input?.[0]?.();
  expect(el("articles").children).toHaveLength(1);

  pageAnswer({ items: sampleArticles.slice(10), page: 2, pages: 2, total: 15 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(el("articles").children).toHaveLength(1);
});

test("a stored first page that arrives after the background's answer is ignored", async () => {
  storedPreview = {
    account: "articles:x",
    articles: [{ ...sampleArticles[0], title: "Stored" }],
    total: 1,
    pendingSaves: {},
  };
  let release!: () => void;
  previewRead = new Promise((resolve) => (release = resolve));
  await domReadyHandler?.();
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(el("articles").children).toHaveLength(10);
  expect(el("page-info").textContent).toBe("of 2");
});

test("another user's shared link does not offer to remove the current page", async () => {
  handleMessage = async () => ({
    diagnostic: null,
    articles: [{ ...sampleArticles[0], url: activeTab.url, excludeFromReconciliation: true }],
    normalizeOnCompare: false,
  });
  await domReadyHandler?.();
  expect(el("save-page-button").textContent).toBe("+");
});

test("popup says why the list is out of date when sync keeps failing", async () => {
  handleMessage = async () => ({
    diagnostic: null,
    articles: [...sampleArticles],
    normalizeOnCompare: false,
    syncProblem: "The server did not accept your login details.",
  });
  await domReadyHandler?.();
  expect(el("articles").children).toHaveLength(10);
  expect(el("article-list").querySelector(".error-banner")).not.toBeNull();
});
