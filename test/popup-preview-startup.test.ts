import { expect, test } from "bun:test";
import { getAccountStorageKeys } from "../src/background/articles-repository";
import type { Settings } from "../src/utils/settings";

// An account switch the worker didn't finish leaves the old account's preview and no articles for
// the new one. The next start must replace it, or every popup draws the old account's first page.
type AlarmListener = (alarm: { name: string }) => Promise<void>;
const alarmListeners: AlarmListener[] = [];
const event = { addListener: () => {} };
const settings = {
  backend: "wallabag",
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
const otherAccountPreview = {
  account: "articles:other",
  articles: [
    { id: 1, title: "Other account", url: "https://example.com/1", created_at: "2026-01-01" },
  ],
  total: 1,
  pendingSaves: {},
};
const local: Record<string, unknown> = { popupPreview: otherAccountPreview };
const pick = (store: Record<string, unknown>, keys: string | string[] | null) =>
  keys === null
    ? { ...store }
    : Object.fromEntries(
        (typeof keys === "string" ? [keys] : keys)
          .filter((k) => k in store)
          .map((k) => [k, store[k]]),
      );

Object.assign(globalThis, {
  browser: {
    runtime: {
      onMessage: event,
      onInstalled: event,
      onStartup: event,
      onMessageExternal: event,
      getURL: (path: string) => path,
    },
    storage: {
      sync: { get: async (keys: string | string[]) => pick(settings, keys), set: async () => {} },
      local: {
        get: async (keys: string | string[] | null) => pick(local, keys),
        set: async (values: Record<string, unknown>) => Object.assign(local, values),
        remove: async (keys: string | string[]) => {
          for (const key of typeof keys === "string" ? [keys] : keys) delete local[key];
        },
      },
    },
    alarms: {
      create: async () => {},
      clear: async () => true,
      get: async () => undefined,
      onAlarm: { addListener: (l: AlarmListener) => alarmListeners.push(l) },
    },
    contextMenus: { onClicked: event, removeAll: async () => {}, create: () => {} },
    notifications: { onClicked: event },
    permissions: { onRemoved: event, contains: async () => true },
    commands: { onCommand: event },
    pageAction: { onClicked: event },
    tabs: { onUpdated: event, onActivated: event },
  },
  fetch: (async () => new Response("", { status: 404 })) as typeof fetch,
});

test("a start without articles replaces another account's popup preview", async () => {
  await import("../src/background/background.ts");
  for (const listener of alarmListeners) await listener({ name: "unrelated" });
  await Bun.sleep(20);
  expect(local.popupPreview).toEqual({
    account: getAccountStorageKeys(settings as Settings).articles,
    articles: [],
    total: 0,
    pendingSaves: {},
  });
});
