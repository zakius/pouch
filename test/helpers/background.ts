import { expect } from "bun:test";
import { setFilterListSources } from "../../src/utils/filter-list-manager";

// A browser for the whole background script. Import this before the background.
type Listener = (...args: never[]) => unknown;
const listeners: Record<string, Listener[]> = {};
const event = (name: string) => ({
  addListener: (listener: Listener) => (listeners[name] ??= []).push(listener),
});
export const fire = (name: string, ...args: unknown[]) =>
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

export const sync: Record<string, unknown> = {};
export const local: Record<string, unknown> = {};
export const notifications: { id: string; message: string }[] = [];
/** What the mocked browser and server do now. */
export const state = {
  bookmarks: [] as { id: string; title: string; url: string; dateAdded: number }[],
  titles: [] as string[],
  granted: true,
  respond: (_method: string): Response => new Response("{}"),
  createBookmark: async (id: string): Promise<{ id: string }> => ({ id }),
};
export const tab = { id: 1, url: "https://a.example/1", title: "Page", active: true };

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
      getChildren: async () => state.bookmarks,
      create: async (details: { title: string; url: string }) => {
        const { id } = await state.createBookmark(`b${state.bookmarks.length + 1}`);
        const bookmark = { id, ...details, dateAdded: 1 };
        state.bookmarks = [...state.bookmarks, bookmark];
        return bookmark;
      },
      remove: async (id: string) => {
        state.bookmarks = state.bookmarks.filter((bookmark) => bookmark.id !== id);
      },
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
    action: { onClicked: event("action") },
    pageAction: {
      setIcon: async () => {},
      setTitle: async ({ title }: { title: string }) => {
        state.titles.push(title);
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
      contains: async () => state.granted,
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
  fetch: async (_url: unknown, init?: RequestInit) => state.respond(init?.method ?? "GET"),
});
setFilterListSources([{ name: "empty", url: "data:text/plain,! empty" }]);

export const send = (type: string, payload: unknown = {}) =>
  new Promise<Record<string, unknown>>((resolve) => {
    listeners.message[0]({ type, payload } as never, {} as never, resolve as never);
  });
export const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await Bun.sleep(10);
  expect(condition()).toBe(true);
};
