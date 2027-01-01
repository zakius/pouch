import { beforeEach, expect, spyOn, test } from "bun:test";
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
  checked: boolean;
  hidden: boolean;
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
    checked: false,
    hidden: false,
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
  "select-articles",
  "selection-bar",
  "selection-footer",
  "selection-count",
  "select-results",
  "clear-selection",
  "download-collection",
  "send-collection",
  "kindle-status",
  "cancel-selection",
]) {
  elements.set(id, makeElement(id));
}
const pagination = makeElement("pagination");
pagination.className = "pagination";

let domReadyHandler: (() => void | Promise<void>) | undefined;
let bodyClickHandler: ((event: MouseEvent) => void) | undefined;
let storageChanged: (changes: Record<string, unknown>, area: string) => void;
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
      onChanged: { addListener: (listener: typeof storageChanged) => (storageChanged = listener) },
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
  expect(el("select-articles").hidden).toBe(true);
  expect(el("articles").querySelector(".kindle-button")).toBeNull();
  expect(el("send-collection").hidden).toBe(true);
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

const store = await import("../src/utils/content-store");
const epub = await import("../src/popup/epub-export");
const checkboxes = () => el("articles").querySelectorAll(".epub-checkbox");
const toggle = (index: number) => {
  const box = checkboxes()[index];
  box.checked = !box.checked;
  box.listeners.change[0]();
};

async function openSelection() {
  handleMessage = async () => ({
    articles: [...sampleArticles],
    epubUrls: sampleArticles.filter((_, i) => i !== 4).map((a) => a.url),
    epubOwner: "articles:a",
  });
  await domReadyHandler?.();
  expect(el("select-articles").hidden).toBe(false);
  expect(el("articles").querySelectorAll(".epub-button")).toHaveLength(9);
  expect(el("articles").querySelector(".kindle-button")).toBeNull();
  click(el("select-articles"));
  expect(el("download-collection").disabled).toBe(true);
}

test("a bookmark without a copy can capture the matching open tab and become selectable", async () => {
  const url = sampleArticles[4].url;
  activeTab = { id: 1, url };
  await openSelection();
  const button = el("articles").querySelector(".capture-content");
  expect(button).not.toBeNull();
  const write = spyOn(store, "saveMissingContent").mockResolvedValue(undefined);
  const tabs = browser.tabs;
  Object.assign(tabs, { executeScript: async () => [{ pageUrl: url, html: "<p>Body</p>" }] });
  try {
    await button!.listeners.click[0]();
    expect(write).toHaveBeenCalledWith("articles:a", url, { html: "<p>Body</p>", text: "" });
    expect(checkboxes()[4].disabled).toBe(false);
  } finally {
    write.mockRestore();
    Reflect.deleteProperty(tabs, "executeScript");
    click(el("cancel-selection"));
  }
});

test("selection spans pages and filters; clearing and cancelling leave articles alone", async () => {
  await openSelection();
  expect(el("send-collection").hidden).toBe(true);
  expect(checkboxes()).toHaveLength(10);
  expect(checkboxes()[4].disabled).toBe(true);
  expect(el("articles").querySelector(".selection-unavailable")?.textContent).toBe(
    "No saved article content",
  );
  expect(el("articles").querySelector(".delete-button")).toBeNull();
  toggle(2);
  el("search").value = "Article";
  el("search").listeners.input[0]();
  click(el("select-results"));
  expect(el("selection-count").textContent).toBe("14 selected");
  expect(el("send-collection").hidden).toBe(true);
  expect(el("download-collection").disabled).toBe(false);
  click(el("next-page"));
  expect(checkboxes().every((box) => box.checked)).toBe(true);
  toggle(0);
  expect(el("download-collection").textContent).toBe("Download EPUB (13)");
  el("search").value = "Special";
  el("search").listeners.input[0]();
  expect(checkboxes()).toHaveLength(1);
  expect(checkboxes()[0].checked).toBe(true);
  click(el("clear-selection"));
  expect(el("selection-count").textContent).toBe("0 selected");
  expect(el("download-collection").disabled).toBe(true);
  toggle(0);
  click(el("cancel-selection"));
  expect(el("selection-bar").hidden).toBe(true);
  expect(el("articles").querySelectorAll(".epub-button")).toHaveLength(1);
  expect(sentMessages.map((msg) => msg.type)).toEqual(["getPopupState"]);
});

test.each(["list", "selection"])(
  "disconnect immediately hides Kindle actions in the %s while keeping local EPUBs available",
  async (view) => {
    const articles = sampleArticles.slice(0, 2);
    const state = { articles, epubOwner: "articles:a", epubUrls: articles.map((a) => a.url) };
    const kindleId = "A".repeat(26);
    handleMessage = async () => ({ ...state, kindleId });
    await domReadyHandler?.();
    expect(el("articles").querySelectorAll(".kindle-button")).toHaveLength(2);
    if (view === "selection") {
      click(el("select-articles"));
      click(el("select-results"));
      expect(el("send-collection").hidden).toBe(false);
    }

    // The background may take time to refresh or fail to answer at all.
    handleMessage = async () => undefined;
    storageChanged({ kindleConnection: { oldValue: { id: kindleId } } }, "local");
    if (view === "selection") {
      expect(el("send-collection").hidden).toBe(true);
      expect(el("download-collection").textContent).toBe("Download EPUB (2)");
      expect(el("download-collection").disabled).toBe(false);
      click(el("cancel-selection"));
    }
    expect(el("articles").querySelector(".kindle-button")).toBeNull();
    expect(el("articles").querySelectorAll(".epub-button")).toHaveLength(2);
  },
);

test("a popup opened before disconnect cannot restore Kindle actions with a late reply", async () => {
  const articles = sampleArticles.slice(0, 2);
  const state = { articles, epubOwner: "articles:a", epubUrls: articles.map((a) => a.url) };
  const kindleId = "A".repeat(26);
  const initial = Promise.withResolvers<unknown>();
  handleMessage = () => initial.promise;
  const ready = domReadyHandler?.();
  handleMessage = async () => state;
  storageChanged({ kindleConnection: { oldValue: { id: kindleId } } }, "local");
  initial.resolve({ ...state, kindleId });
  await ready;
  expect(el("articles").querySelectorAll(".epub-button")).toHaveLength(2);
  expect(el("articles").querySelector(".kindle-button")).toBeNull();
  click(el("select-articles"));
  click(el("select-results"));
  expect(el("download-collection").textContent).toBe("Download EPUB (2)");
  expect(el("send-collection").hidden).toBe(true);
});

test("a local single download never depends on a remote image, even with Kindle connected", async () => {
  const [article] = sampleArticles;
  handleMessage = async () => ({
    articles: [article],
    epubOwner: "articles:a",
    epubUrls: [article.url],
    kindleId: "A".repeat(26),
  });
  const read = spyOn(store, "readExportContent").mockResolvedValue([
    {
      url: article.url,
      html: '<p>Local text</p><img src="https://images.test/photo.jpg" alt="Photo">',
      text: "Local text",
      capturedAt: "",
      title: "Test",
    },
  ]);
  const check = spyOn(store, "checkContentOwner").mockResolvedValue(undefined);
  const download = spyOn(epub, "downloadEpub").mockImplementation(() => {});
  try {
    await domReadyHandler?.();
    click(el("articles").querySelectorAll(".epub-button")[0]);
    await Bun.sleep(0);
    expect(download).toHaveBeenCalledTimes(1);
    const [bytes, name] = download.mock.calls[0];
    expect(name).toBe("Test.epub");
    const book = new TextDecoder().decode(bytes);
    expect(book).toContain("Local text");
    expect(book).not.toContain('<img src="https:');
    expect(sentMessages.map((message) => message.type)).toEqual(["getPopupState"]);
  } finally {
    read.mockRestore();
    check.mockRestore();
    download.mockRestore();
  }
});

test("Kindle sends a single EPUB or one collection, preserves failed selections and ignores double clicks", async () => {
  const articles = sampleArticles.slice(0, 2);
  const owner = "articles:a";
  const kindleId = "A".repeat(26);
  let success = true;
  const uploads: { fileName: string; epub: string; owner: string; id: string }[] = [];
  handleMessage = async (msg) => {
    if (msg.type === "getPopupState")
      return { articles, epubOwner: owner, epubUrls: articles.map((a) => a.url), kindleId };
    if (msg.type === "sendToKindle") {
      uploads.push(msg.payload as (typeof uploads)[number]);
      return success ? { success } : { error: "Gmail rate limit reached." };
    }
  };
  const read = spyOn(store, "readExportContent").mockImplementation(async (_, groups) =>
    groups.map(([url]) => ({
      url,
      html: "<p>Body</p>",
      text: "Body",
      capturedAt: "",
      title: "Test",
    })),
  );
  const check = spyOn(store, "checkContentOwner").mockResolvedValue(undefined);
  const download = spyOn(epub, "downloadEpub").mockImplementation(() => {});
  try {
    await domReadyHandler?.();
    const buttons = el("articles").querySelectorAll(".kindle-button");
    expect(buttons).toHaveLength(2);
    click(buttons[0]);
    click(buttons[1]);
    await Bun.sleep(0);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]).toMatchObject({ fileName: "Test.epub", owner, id: kindleId });
    expect(atob(uploads[0].epub)).toContain("chapter.xhtml");
    expect(el("kindle-status").textContent).toContain("Gmail accepted");
    click(el("select-articles"));
    expect(el("send-collection").hidden).toBe(false);
    expect(el("send-collection").disabled).toBe(true);
    click(el("select-results"));
    expect(el("send-collection").textContent).toBe("Send to Kindle (2)");
    success = false;
    click(el("send-collection"));
    click(el("send-collection"));
    expect(el("download-collection").disabled).toBe(true);
    await Bun.sleep(0);
    expect(uploads).toHaveLength(2);
    expect(atob(uploads[1].epub)).toContain("chapter-002.xhtml");
    expect(el("sr-live").textContent).toContain("Gmail rate limit");
    expect(el("selection-count").textContent).toBe("2 selected");
    success = true;
    click(el("send-collection"));
    await Bun.sleep(0);
    expect(el("selection-footer").hidden).toBe(true);
    expect(uploads).toHaveLength(3);
    expect(download).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    check.mockRestore();
    download.mockRestore();
  }
});

test("a missing local copy stops Kindle delivery before anything leaves the popup", async () => {
  await openSelection();
  click(el("cancel-selection"));
  const [article] = sampleArticles;
  handleMessage = async () => ({
    articles: [article],
    epubUrls: [article.url],
    epubOwner: "articles:a",
    kindleId: "A".repeat(26),
  });
  const read = spyOn(store, "readExportContent").mockResolvedValue([undefined]);
  const check = spyOn(store, "checkContentOwner").mockResolvedValue(undefined);
  try {
    await domReadyHandler?.();
    click(el("select-articles"));
    click(el("select-results"));
    click(el("send-collection"));
    await Bun.sleep(0);
    expect(el("sr-live").textContent).toContain("No EPUB sent");
    expect(el("selection-count").textContent).toBe("0 selected");
    expect(sentMessages.some((msg) => msg.type === "sendToKindle")).toBe(false);
  } finally {
    read.mockRestore();
    check.mockRestore();
  }
});

test("changing the Kindle connection during preparation aborts the export and preserves the selection", async () => {
  const images = await import("../src/popup/epub-images");
  const articles = sampleArticles.slice(0, 2);
  const urls = articles.map((article) => article.url);
  let kindleId = "A".repeat(26);
  handleMessage = async () => ({
    articles,
    epubUrls: urls,
    epubOwner: "articles:a",
    kindleId,
  });
  const read = spyOn(store, "readExportContent").mockResolvedValue(
    urls.map((url) => ({ url, html: "<img>", text: "Body", capturedAt: "" })),
  );
  const started = Promise.withResolvers<AbortSignal>();
  const prepare = spyOn(images, "buildKindleBook").mockImplementation(async (_, __, { signal }) => {
    started.resolve(signal);
    await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    signal.throwIfAborted();
    throw new Error("Expected cancellation");
  });
  try {
    await domReadyHandler?.();
    click(el("select-articles"));
    click(el("select-results"));
    click(el("send-collection"));
    const signal = await started.promise;
    kindleId = "B".repeat(26);
    storageChanged({ kindleConnection: { newValue: { id: kindleId } } }, "local");
    await Bun.sleep(0);
    expect(signal.aborted).toBe(true);
    expect(sentMessages.some((msg) => msg.type === "sendToKindle")).toBe(false);
    expect(el("selection-count").textContent).toBe("2 selected");
    expect(el("send-collection").disabled).toBe(false);
  } finally {
    read.mockRestore();
    prepare.mockRestore();
  }
});

test("double clicking exports once, in list order, including a hidden selection", async () => {
  await openSelection();
  const read = spyOn(store, "readExportContent").mockImplementation(async (_, groups) =>
    groups.map(([url]) => ({ url, html: "<p>Body</p>", text: "Body", capturedAt: "" })),
  );
  const check = spyOn(store, "checkContentOwner").mockResolvedValue(undefined);
  const download = spyOn(epub, "downloadEpub").mockImplementation(() => {});
  try {
    toggle(2);
    toggle(0);
    el("search").value = "Special";
    el("search").listeners.input[0]();
    expect(read).not.toHaveBeenCalled();
    click(el("download-collection"));
    click(el("download-collection"));
    expect(el("download-collection").disabled).toBe(true);
    await Bun.sleep(0);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith("articles:a", [
      [sampleArticles[0].url],
      [sampleArticles[2].url],
    ]);
    expect(download).toHaveBeenCalledTimes(1);
    expect(download.mock.calls[0][1]).toMatch(/^Pouch-\d{4}-\d{2}-\d{2}\.epub$/);
    expect(el("selection-footer").hidden).toBe(true);
    expect(el("sr-live").textContent).toBe("EPUB download started.");
    expect(sentMessages.map((msg) => msg.type)).toEqual(["getPopupState"]);
  } finally {
    read.mockRestore();
    check.mockRestore();
    download.mockRestore();
  }
});

test("missing copies are named, read failures allow retry, and changing account cancels export", async () => {
  await openSelection();
  const copy = { url: sampleArticles[0].url, html: "<p>Body</p>", text: "Body", capturedAt: "" };
  const read = spyOn(store, "readExportContent")
    .mockResolvedValueOnce([copy, undefined])
    .mockRejectedValueOnce(new Error("Cannot read articles"))
    .mockResolvedValue([copy]);
  const check = spyOn(store, "checkContentOwner").mockResolvedValue(undefined);
  const download = spyOn(epub, "downloadEpub").mockImplementation(() => {});
  try {
    toggle(0);
    toggle(2);
    click(el("download-collection"));
    await Bun.sleep(0);
    expect(el("sr-live").textContent).toContain(sampleArticles[2].title);
    expect(el("selection-count").textContent).toBe("1 selected");
    expect(checkboxes()[0].checked).toBe(true);
    expect(checkboxes()[2].disabled).toBe(true);
    click(el("download-collection"));
    await Bun.sleep(0);
    expect(el("download-collection").disabled).toBe(false);
    expect(checkboxes()[0].checked).toBe(true);
    click(el("download-collection"));
    storageChanged({ backend: { oldValue: "bookmarks", newValue: "wallabag" } }, "sync");
    await Bun.sleep(0);
    expect(el("selection-footer").hidden).toBe(true);
    expect(el("select-articles").hidden).toBe(true);
    expect(el("sr-live").textContent).toContain("Account changed");
    expect(download).not.toHaveBeenCalled();
  } finally {
    read.mockRestore();
    check.mockRestore();
    download.mockRestore();
  }
});

test("a removed entry does not disable a remaining entry with the same stored URL", async () => {
  const first = sampleArticles[0];
  const other = { ...sampleArticles[1], givenUrl: first.url };
  let articles = [first, other];
  handleMessage = async () => ({ articles, epubUrls: [first.url], epubOwner: "articles:a" });
  await domReadyHandler?.();
  click(el("select-articles"));
  click(el("select-results"));
  expect(el("selection-count").textContent).toBe("2 selected");
  articles = [other];
  for (const listener of runtimeListeners) {
    listener({ type: "cacheUpdated", event: { type: "synced", total: 1 } }, {}, () => {});
  }
  await Bun.sleep(0);
  const read = spyOn(store, "readExportContent").mockResolvedValue([
    { url: first.url, html: "<p>Body</p>", text: "Body", capturedAt: "" },
  ]);
  const check = spyOn(store, "checkContentOwner").mockResolvedValue(undefined);
  const download = spyOn(epub, "downloadEpub").mockImplementation(() => {});
  try {
    click(el("download-collection"));
    await Bun.sleep(0);
    expect(download).not.toHaveBeenCalled();
    expect(el("sr-live").textContent).toContain(first.title);
    expect(el("selection-count").textContent).toBe("1 selected");
    expect(checkboxes()[0].checked).toBe(true);
    expect(checkboxes()[0].disabled).toBe(false);
    click(el("download-collection"));
    await Bun.sleep(0);
    expect(download).toHaveBeenCalledTimes(1);
  } finally {
    read.mockRestore();
    check.mockRestore();
    download.mockRestore();
  }
});
