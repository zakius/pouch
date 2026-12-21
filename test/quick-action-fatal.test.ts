import { afterAll, expect, test } from "bun:test";
import { POUCH_ID } from "../src/utils/chromium";
import quickActionsManifest from "../src/quick-actions/manifest.json" with { type: "json" };

const original = Object.getOwnPropertyDescriptor(globalThis, "browser");
const disabled: (number | undefined)[] = [];
const enabled: number[] = [];
const badges: string[] = [];
const titles: string[] = [];
const sentMessages: { target: string; message: unknown }[] = [];
const closedTab = 999;
let diagnostic: unknown = { code: "FATAL_LOCAL_STORAGE" };
let holdBadge = false;
let releaseBadge!: () => void;
let badgeStarted!: () => void;
let listener!: (
  message: unknown,
  sender: { id: string },
  sendResponse: (response?: unknown) => void,
) => unknown;
let onInstalledListener: (() => void) | undefined;
let onStartupListener: (() => void) | undefined;
let onRemovedListener: ((tabId: number) => void) | undefined;
Object.assign(globalThis, {
  browser: {
    action: {
      disable: async (id?: number) => {
        disabled.push(id);
      },
      enable: async (id: number) => {
        enabled.push(id);
      },
      setBadgeText: async ({ text }: { text: string }) => {
        if (holdBadge && text === "") {
          badgeStarted();
          await new Promise<void>((resolve) => {
            releaseBadge = resolve;
          });
        }
        badges.push(text);
      },
      setTitle: async ({ title }: { title: string }) => {
        titles.push(title);
      },
      setIcon: async ({ tabId }: { tabId: number }) => {
        if (tabId === closedTab) throw new Error(`No tab with id: ${tabId}.`);
      },
      onClicked: { addListener: () => {} },
    },
    tabs: {
      query: async () => [{ id: 1 }, { id: 2 }],
      onRemoved: {
        addListener: (cb: (tabId: number) => void) => {
          onRemovedListener = cb;
        },
      },
    },
    runtime: {
      sendMessage: async (target: string, message: unknown) => {
        sentMessages.push({ target, message });
        return diagnostic;
      },
      onInstalled: {
        addListener: (cb: () => void) => {
          onInstalledListener = cb;
        },
      },
      onStartup: {
        addListener: (cb: () => void) => {
          onStartupListener = cb;
        },
      },
      onMessageExternal: {
        addListener: (callback: typeof listener) => {
          listener = callback;
        },
      },
    },
  },
});
await import("../src/quick-actions/background");
afterAll(() => {
  if (original) Object.defineProperty(globalThis, "browser", original);
  else Reflect.deleteProperty(globalThis, "browser");
});

function sendExternal(message: unknown, sender: { id: string }): Promise<unknown> {
  return new Promise((resolve) => {
    let settled = false;
    const sendResponse = (response?: unknown) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };
    const result = listener(message, sender, sendResponse);
    if (result !== true && !settled) {
      settled = true;
      resolve(result);
    }
  });
}

test("Quick Actions manifest defaults disabled and avoids top-level refreshUi wakes", () => {
  expect(quickActionsManifest.action.default_state).toBe("disabled");
  // Loading the service worker or firing tabs.onRemoved must not ping-pong Pouch with refreshUi.
  expect(sentMessages).toEqual([]);
  onRemovedListener?.(42);
  expect(sentMessages).toEqual([]);

  onInstalledListener?.();
  expect(sentMessages).toEqual([{ target: POUCH_ID, message: { type: "refreshUi" } }]);

  sentMessages.length = 0;
  onStartupListener?.();
  expect(sentMessages).toEqual([{ target: POUCH_ID, message: { type: "refreshUi" } }]);
  sentMessages.length = 0;
});

test("Quick Actions onMessageExternal uses sendResponse + return true for POUCH_ID and returns undefined for foreign senders", async () => {
  let foreignResponded = false;
  const foreignResult = listener(
    { type: "fatalStorage", error: "spoofed" },
    { id: "untrusted" },
    () => {
      foreignResponded = true;
    },
  );
  expect(foreignResult).toBeUndefined();
  expect(foreignResponded).toBe(false);

  let pouchResponded = false;
  let resolveResponse!: () => void;
  const responsePromise = new Promise<void>((resolve) => {
    resolveResponse = resolve;
  });
  const pouchResult = listener(
    { type: "pageState", tabId: 10, saved: false },
    { id: POUCH_ID },
    () => {
      pouchResponded = true;
      resolveResponse();
    },
  );
  expect(pouchResult).toBe(true);
  await responsePromise;
  expect(pouchResponded).toBe(true);
  enabled.length = 0;
  disabled.length = 0;
  badges.length = 0;
  titles.length = 0;
});

test("Chromium Quick Actions shows fatal diagnostics and disables each tab until reinitialization", async () => {
  await sendExternal({ type: "pageState", tabId: 1, saved: false }, { id: POUCH_ID });
  await sendExternal(
    { type: "fatalStorage", error: "Pouch stopped. Remote save succeeded." },
    { id: "untrusted" },
  );
  expect(disabled.every((id) => id === undefined)).toBe(true);
  holdBadge = true;
  const ready = new Promise<void>((resolve) => {
    badgeStarted = resolve;
  });
  const pending = sendExternal({ type: "pageState", tabId: 1, saved: false }, { id: POUCH_ID });
  await ready;
  await sendExternal(
    { type: "fatalStorage", error: "Pouch stopped. Remote save succeeded." },
    { id: POUCH_ID },
  );
  holdBadge = false;
  releaseBadge();
  await pending;
  expect(disabled).toContain(1);
  expect(disabled).toContain(2);
  expect(badges.at(-1)).toBe("!");
  expect(titles.at(-1)).toContain("Remote save succeeded");
  await sendExternal({ type: "pageState", tabId: 1, saved: true }, { id: POUCH_ID });
  expect(badges.at(-1)).toBe("!");
  expect(enabled).toEqual([1]);
  diagnostic = undefined;
  await sendExternal({ type: "pageState", tabId: 1, saved: true }, { id: POUCH_ID });
  expect(badges.at(-1)).toBe("!");
  expect(enabled).toEqual([1]);
  diagnostic = null;
  await sendExternal({ type: "pageState", tabId: 1, saved: true }, { id: POUCH_ID });
  expect(badges.at(-1)).toBe("");
  expect(enabled).toEqual([1, 1]);
});

test("Quick Actions updates only the reported tab, even after a state for a closed tab", async () => {
  enabled.length = 0;
  await sendExternal({ type: "pageState", tabId: closedTab, saved: true }, { id: POUCH_ID });
  await sendExternal({ type: "pageState", tabId: 3, saved: true }, { id: POUCH_ID });
  expect(enabled).toEqual([closedTab, 3]);
});

test("split Chromium Pouch + Quick Actions handles optimistic click, double-click coalescing, and rollback on background tab", () => {
  const script = `
    import assert from "node:assert/strict";

    const externalListeners = [];
    let actionClickListener;
    const actionState = new Map();
    const syncStore = {
      backend: "bookmarks",
      logLevel: 3,
      normalizeOnSave: false,
      normalizeOnCompare: false,
      apiConfig: {},
    };
    const localStore = {};
    let currentTabs = [
      { id: 5, url: "https://split.example/article", title: "Split", active: true, windowId: 1 },
      { id: 6, url: "https://split.example/other", title: "Other", active: false, windowId: 1 },
    ];
    let releaseCreate;
    let createStarted;
    let createCalls = 0;
    let releaseRemove;
    let removeStarted;
    let removeReject = false;
    const event = { addListener: () => {} };

    globalThis.chrome = {
      runtime: {
        getURL: (p) => p,
        onMessage: event,
        onInstalled: event,
        onStartup: event,
        onMessageExternal: {
          addListener: (l) => externalListeners.push(l),
        },
        sendMessage: (target, msg) =>
          new Promise((resolve) => {
            if (typeof target !== "string") {
              resolve(undefined);
              return;
            }
            const senderId = target === POUCH_ID ? QUICK_ACTIONS_ID : POUCH_ID;
            for (const l of externalListeners) {
              let settled = false;
              const ret = l(msg, { id: senderId }, (resp) => {
                if (!settled) {
                  settled = true;
                  resolve(resp);
                }
              });
              if (ret === true) return;
            }
            resolve(undefined);
          }),
      },
      action: {
        disable: async () => {},
        enable: async (tabId) => {
          actionState.set(tabId, { ...(actionState.get(tabId) ?? {}), enabled: true });
        },
        setBadgeText: async () => {},
        setIcon: async ({ tabId, path }) => {
          actionState.set(tabId, { ...(actionState.get(tabId) ?? {}), path });
        },
        setTitle: async ({ tabId, title }) => {
          if (tabId !== undefined) {
            actionState.set(tabId, { ...(actionState.get(tabId) ?? {}), title });
          }
        },
        onClicked: {
          addListener: (l) => {
            actionClickListener = l;
          },
        },
      },
      storage: {
        sync: {
          get: async (keys) => {
            const list = typeof keys === "string" ? [keys] : keys;
            const out = {};
            for (const k of list) if (k in syncStore) out[k] = syncStore[k];
            return out;
          },
          set: async (v) => Object.assign(syncStore, v),
        },
        local: {
          get: async (keys) => {
            if (keys === null) return { ...localStore };
            const list = typeof keys === "string" ? [keys] : keys;
            const out = {};
            for (const k of list) if (k in localStore) out[k] = localStore[k];
            return out;
          },
          set: async (v) => Object.assign(localStore, v),
          remove: async (keys) => {
            for (const k of typeof keys === "string" ? [keys] : keys) delete localStore[k];
          },
        },
        onChanged: event,
      },
      bookmarks: {
        getTree: async () => [{ id: "1", title: "Pouch", children: [] }],
        getChildren: async () => [],
        create: async (details) => {
          createCalls++;
          createStarted?.();
          await new Promise((r) => {
            releaseCreate = r;
          });
          return { id: "bm-split-1", title: details.title ?? "", url: details.url ?? "" };
        },
        remove: async () => {
          removeStarted?.();
          await new Promise((r) => {
            releaseRemove = r;
          });
          if (removeReject) throw new Error("permission denied");
        },
      },
      alarms: { clear: async () => true, create: async () => {}, get: async () => undefined, onAlarm: event },
      contextMenus: { create: (_d, cb) => cb?.(), update: async () => {}, onClicked: event, removeAll: async () => {} },
      idle: { queryState: async () => "active" },
      notifications: { create: async () => {}, onClicked: event },
      permissions: { onRemoved: event, contains: async () => true },
      windows: { WINDOW_ID_NONE: -1, get: async () => ({ id: 1, focused: true }), onFocusChanged: event },
      commands: { onCommand: event },
      tabs: {
        query: async () => currentTabs.filter((t) => t.active),
        get: async (id) => currentTabs.find((t) => t.id === id) ?? {},
        onUpdated: event,
        onActivated: event,
        onRemoved: event,
      },
    };

    const { POUCH_ID, QUICK_ACTIONS_ID } = await import("./src/utils/chromium.ts");
    await import("./src/quick-actions/background.ts");
    await import("./src/background/background.ts");

    // 1. Prime initial tab state via refreshUi -> Quick Actions enables tab 5 as unsaved.
    await chrome.runtime.sendMessage(POUCH_ID, { type: "refreshUi" });
    assert.equal(actionState.get(5)?.title, "Save to Pouch");
    assert.equal(actionState.get(5)?.enabled, true);

    // 2. Click Quick Actions -> flips optimistically to saved BEFORE bookmarks.create resolves.
    const started = new Promise((r) => {
      createStarted = r;
    });
    actionClickListener({ id: 5 });
    await started;
    assert.equal(actionState.get(5)?.title, "Article saved");

    // 3. Rapid double-click while in-flight is ignored -> icon stays saved, no duplicate save.
    actionClickListener({ id: 5 });
    await Bun.sleep(15);
    assert.equal(actionState.get(5)?.title, "Article saved");
    assert.equal(createCalls, 1);

    // Let save finish and reconcile.
    releaseCreate();
    await Bun.sleep(25);
    assert.equal(actionState.get(5)?.title, "Article saved");
    // Pouch still ignores a second click this soon after a fast save, so the icon stays too.
    actionClickListener({ id: 5 });
    await Bun.sleep(15);
    assert.equal(actionState.get(5)?.title, "Article saved");
    await Bun.sleep(600); // Past the double-click window.

    // 4. Click Quick Actions to remove, then switch active tab to tab 6 BEFORE remote remove fails and rolls back -> background tab 5 still reverts back to saved!
    const remStarted = new Promise((r) => {
      removeStarted = r;
    });
    removeReject = true;
    actionClickListener({ id: 5 });
    await remStarted;
    assert.equal(actionState.get(5)?.title, "Save to Pouch");

    currentTabs[0].active = false;
    currentTabs[1].active = true;
    releaseRemove();
    for (let i = 0; i < 100 && actionState.get(5)?.title !== "Article saved"; i++) {
      await Bun.sleep(5);
    }
    assert.equal(actionState.get(5)?.title, "Article saved");
  `;
  const result = Bun.spawnSync([process.execPath, "-e", script], {
    cwd: process.cwd(),
    env: { ...process.env, POUCH_TARGET: "chromium" },
    timeout: 10_000,
  });
  expect({
    status: result.exitCode,
    stderr: result.stderr.toString(),
  }).toEqual({ status: 0, stderr: "" });
});
