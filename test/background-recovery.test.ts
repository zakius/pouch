import { expect, test } from "bun:test";
import { setFilterListSources } from "../src/utils/filter-list-manager";
import { DEFAULT_SETTINGS } from "../src/utils/settings";

// The background from start to finish, with one worker for the whole file.
type Listener = (...args: never[]) => unknown;
const listeners: Record<string, Listener[]> = {};
const event = (name: string) => ({
  addListener: (listener: Listener) => (listeners[name] ??= []).push(listener),
});
const fire = (name: string, ...args: unknown[]) =>
  Promise.all((listeners[name] ?? []).map((listener) => listener(...(args as never[]))));
const pick = (store: Record<string, unknown>, keys: string | string[] | null) =>
  keys === null
    ? { ...store }
    : Object.fromEntries(
        [keys]
          .flat()
          .filter((key) => key in store)
          .map((key) => [key, store[key]]),
      );

const sync: Record<string, unknown> = { backend: "from-a-newer-version", apiConfig: {} };
const local: Record<string, unknown> = {};
const notifications: { id: string; message: string }[] = [];
let bookmarks: { id: string; title: string; url: string; dateAdded: number }[] = [];
let titles: string[] = [];
let granted = true;
let respond = () => new Response("{}");
const tab = { id: 1, url: "https://a.example/1", title: "Page", active: true };

Object.assign(globalThis, {
  browser: {
    runtime: {
      getURL: (path: string) => path,
      onMessage: event("message"),
      onInstalled: event("installed"),
      onStartup: event("startup"),
      sendMessage: async () => {},
    },
    storage: {
      sync: {
        get: async (keys: string[]) => pick(sync, keys),
        set: async (values: Record<string, unknown>) => {
          Object.assign(sync, values);
        },
      },
      local: {
        get: async (keys: string | string[] | null) => pick(local, keys),
        set: async (values: Record<string, unknown>) => {
          Object.assign(local, values);
        },
        remove: async (keys: string | string[]) => {
          for (const key of [keys].flat()) delete local[key];
        },
      },
      onChanged: event("storage"),
    },
    bookmarks: {
      getTree: async () => [{ id: "folder", title: "Pouch", children: [] }],
      getChildren: async () => bookmarks,
      onCreated: event("bookmarkCreated"),
      onRemoved: event("bookmarkRemoved"),
      onChanged: event("bookmarkChanged"),
      onMoved: event("bookmarkMoved"),
    },
    alarms: { clear: async () => {}, create: async () => {}, onAlarm: event("alarm") },
    contextMenus: {
      create: (_details: unknown, callback?: () => void) => callback?.(),
      update: async () => {},
      removeAll: async () => {},
      onClicked: event("menu"),
    },
    idle: { queryState: async () => "active" },
    pageAction: {
      setIcon: async () => {},
      setTitle: async ({ title }: { title: string }) => {
        titles.push(title);
      },
      show: async () => {},
      onClicked: event("page"),
    },
    notifications: {
      create: async (id: string, { message }: { message: string }) => {
        notifications.push({ id, message });
      },
      onClicked: event("notification"),
    },
    permissions: {
      contains: async () => granted,
      onRemoved: event("permissionRemoved"),
    },
    commands: { onCommand: event("command") },
    tabs: {
      query: async () => [tab],
      get: async () => tab,
      onUpdated: event("tabUpdated"),
      onActivated: event("tabActivated"),
    },
  },
  fetch: async () => respond(),
});
setFilterListSources([{ name: "empty", url: "data:text/plain,! empty" }]);

const send = (type: string, payload: unknown = {}) =>
  new Promise<Record<string, unknown>>((resolve) => {
    listeners.message[0]({ type, payload } as never, {} as never, resolve as never);
  });
const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10);
  expect(condition()).toBe(true);
};

await import("../src/background/background");

test("unreadable settings report an error instead of using bookmarks, until saved again", async () => {
  expect(await send("getPopupState")).toMatchObject({ code: "ConfigurationFailure" });
  expect(
    await send("saveArticle", { url: "https://a.example/new", title: "New" }),
  ).toMatchObject({ code: "ConfigurationFailure" });

  expect(await send("saveSettings", { settings: DEFAULT_SETTINGS })).toEqual({ success: true });
  expect(await send("getPopupState")).toMatchObject({ articles: [] });
});

const raindrop = (apiKey: string) => ({
  settings: { ...DEFAULT_SETTINGS, backend: "raindrop", apiConfig: { apiKey } },
});
const item = { _id: 1, title: "One", link: tab.url, created: "2026-01-01T00:00:00Z" };
const list = () => Response.json({ result: true, items: [item], count: 1 });

test("a rejected login is reported once, shown in the popup and cleared by the next sync", async () => {
  respond = list;
  await send("saveSettings", raindrop("good"));
  await until(() => Object.keys(local).some((key) => key.startsWith("lastSyncTimestamp:")));
  notifications.length = 0;

  respond = () => Response.json({}, { status: 500 });
  await fire("alarm", { name: "refresh" });
  expect((await send("getPopupState")).syncProblem).toBeUndefined();
  expect(notifications).toEqual([]);

  respond = () => Response.json({}, { status: 401 });
  await fire("alarm", { name: "refresh" });
  await fire("alarm", { name: "refresh" });
  expect(notifications).toHaveLength(1);
  expect(notifications[0].message).toContain("did not accept your login details");
  const { syncProblem, articles } = await send("getPopupState");
  expect(syncProblem).toContain("did not accept your login details");
  expect(articles).toHaveLength(1);

  respond = list;
  await fire("alarm", { name: "refresh" });
  expect((await send("getPopupState")).syncProblem).toBeUndefined();
});

test("a first sync that fails after saving settings is reported at once", async () => {
  notifications.length = 0;
  respond = () => Response.json({}, { status: 500 });
  await send("saveSettings", raindrop("unreachable"));
  await until(() => notifications.length > 0);
  expect((await send("getPopupState")).syncProblem).toContain("HTTP 500");
});

test("a bookmark added in the browser shows as saved without waiting for the periodic sync", async () => {
  await send("saveSettings", { settings: DEFAULT_SETTINGS });
  await until(() => Object.keys(local).some((key) => key.startsWith("lastSyncTimestamp:")));
  titles = [];
  bookmarks = [{ id: "b1", title: "One", url: tab.url, dateAdded: 1 }];
  await fire("bookmarkCreated", "b1", bookmarks[0]);
  await until(() => titles.at(-1) === "Article saved");
  expect((await send("getPopupState")).articles).toHaveLength(1);
});

test("an account switched on another device loads its articles right away", async () => {
  respond = list;
  titles = [];
  const { settings } = raindrop("other-device");
  Object.assign(sync, settings);
  await fire("storage", { backend: { oldValue: "bookmarks", newValue: "raindrop" } }, "sync");
  await until(() => titles.at(-1) === "Article saved");
  expect((await send("getPopupState")).articles).toMatchObject([{ id: 1 }]);
});

test("an account switched on another device asks for the missing server permission", async () => {
  granted = false;
  notifications.length = 0;
  Object.assign(sync, raindrop("no-permission").settings);
  await fire("storage", { apiConfig: { newValue: { apiKey: "no-permission" } } }, "sync");
  await until(() => notifications.length > 0);
  expect(notifications.map((notification) => notification.id)).toEqual(["pouch-permissions"]);
  expect((await send("getPopupState")).syncProblem).toContain("permission");
});
