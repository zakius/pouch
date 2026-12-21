import { expect, test } from "bun:test";
import { DEFAULT_SETTINGS } from "../src/utils/settings";
import { fire, local, notifications, send, state, sync, tab, until } from "./helpers/background";

// One background for the whole file.
Object.assign(sync, { backend: "from-a-newer-version", apiConfig: {} });
state.bookmarks = [{ id: "b0", title: "Old", url: "https://a.example/old", dateAdded: 1 }];
await import("../src/background/background");

test("unreadable settings report an error instead of using bookmarks, until saved again", async () => {
  expect(await send("getPopupState")).toMatchObject({ code: "ConfigurationFailure" });
  expect(
    await send("saveArticle", { url: "https://a.example/new", title: "New" }),
  ).toMatchObject({ code: "ConfigurationFailure" });

  expect(await send("saveSettings", { settings: DEFAULT_SETTINGS })).toEqual({ success: true });
  // The repaired account loads its list, although the defaults look unchanged.
  await until(() => Object.keys(local).some((key) => key.startsWith("lastSyncTimestamp:")));
  expect(await send("getPopupState")).toMatchObject({ articles: [{ id: "b0" }] });
});

const raindrop = (apiKey: string) => ({
  settings: { ...DEFAULT_SETTINGS, backend: "raindrop", apiConfig: { apiKey } },
});
const item = { _id: 1, title: "One", link: tab.url, created: "2026-01-01T00:00:00Z" };
const list = () => Response.json({ result: true, items: [item], count: 1 });

test("a rejected login is reported once, shown in the popup and cleared by the next sync", async () => {
  state.respond = list;
  await send("saveSettings", raindrop("good"));
  await until(() => Object.keys(local).some((key) => key.startsWith("lastSyncTimestamp:")));
  notifications.length = 0;

  state.respond = () => Response.json({}, { status: 500 });
  await fire("alarm", { name: "refresh" });
  expect((await send("getPopupState")).syncProblem).toBeUndefined();
  expect(notifications).toEqual([]);

  state.respond = () => Response.json({}, { status: 401 });
  await fire("alarm", { name: "refresh" });
  await fire("alarm", { name: "refresh" });
  expect(notifications).toHaveLength(1);
  expect(notifications[0].message).toContain("did not accept your login details");
  const { syncProblem, articles } = await send("getPopupState");
  expect(syncProblem).toContain("did not accept your login details");
  expect(articles).toHaveLength(1);

  state.respond = list;
  await fire("alarm", { name: "refresh" });
  expect((await send("getPopupState")).syncProblem).toBeUndefined();
});

test("a first sync that fails after saving settings is reported at once", async () => {
  notifications.length = 0;
  state.respond = () => Response.json({}, { status: 500 });
  await send("saveSettings", raindrop("unreachable"));
  await until(() => notifications.length > 0);
  expect((await send("getPopupState")).syncProblem).toContain("HTTP 500");
});

test("a bookmark added in the browser shows as saved without waiting for the periodic sync", async () => {
  await send("saveSettings", { settings: DEFAULT_SETTINGS });
  await until(() => Object.keys(local).some((key) => key.startsWith("lastSyncTimestamp:")));
  state.titles = [];
  state.bookmarks = [{ id: "b1", title: "One", url: tab.url, dateAdded: 1 }];
  await fire("bookmarkCreated", "b1", state.bookmarks[0]);
  await until(() => state.titles.at(-1) === "Article saved");
  expect((await send("getPopupState")).articles).toHaveLength(1);
});

test("an account switched on another device loads its articles right away", async () => {
  state.respond = list;
  state.titles = [];
  const { settings } = raindrop("other-device");
  Object.assign(sync, settings);
  await fire("storage", { backend: { oldValue: "bookmarks", newValue: "raindrop" } }, "sync");
  await until(() => state.titles.at(-1) === "Article saved");
  expect((await send("getPopupState")).articles).toMatchObject([{ id: 1 }]);
});

test("an account switched on another device asks for the missing server permission", async () => {
  state.granted = false;
  notifications.length = 0;
  Object.assign(sync, raindrop("no-permission").settings);
  await fire("storage", { apiConfig: { newValue: { apiKey: "no-permission" } } }, "sync");
  await until(() => notifications.length > 0);
  expect(notifications.map((notification) => notification.id)).toEqual(["pouch-permissions"]);
  expect((await send("getPopupState")).syncProblem).toContain("permission");
});

test("unusable settings from another device stop saves to the old account", async () => {
  state.granted = true;
  state.respond = list;
  await send("saveSettings", raindrop("left"));
  const methods: string[] = [];
  state.respond = (method) => {
    methods.push(method);
    return list();
  };
  Object.assign(sync, { backend: "from-a-newer-version" });
  await fire("storage", { backend: { newValue: "from-a-newer-version" } }, "sync");
  expect(
    await send("saveArticle", { url: "https://a.example/private", title: "Private" }),
  ).toMatchObject({ code: "ConfigurationFailure" });
  expect(methods).not.toContain("POST");

  Object.assign(sync, raindrop("back").settings);
  await fire("storage", { backend: { newValue: "raindrop" } }, "sync");
  await until(() => state.titles.at(-1) === "Article saved");
  expect((await send("getPopupState")).articles).toMatchObject([{ id: 1 }]);
});

test("a settings change that cannot be read stops saves to the old account until it can", async () => {
  const keys: (string | null)[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      if (init?.method !== "POST") return list();
      keys.push(new Headers(init.headers).get("Authorization"));
      return Response.json({
        result: true,
        item: { ...item, _id: 3, link: "https://a.example/other" },
      });
    },
    { preconnect: () => {} },
  );
  const originalGet = browser.storage.sync.get;
  Object.assign(sync, raindrop("newer").settings);
  browser.storage.sync.get = async () => {
    browser.storage.sync.get = originalGet;
    throw new Error("unavailable");
  };
  await fire("storage", { apiConfig: { newValue: { apiKey: "newer" } } }, "sync");
  await send("saveArticle", { url: "https://a.example/other", title: "Other" });
  await until(() => keys.length > 0);
  await Bun.sleep(20);
  globalThis.fetch = originalFetch;
  expect(keys).toEqual(["Bearer newer"]);
});

test("saving settings once after granting a permission also uploads the waiting saves", async () => {
  expect(await send("saveSettings", raindrop("waiting"))).toEqual({ success: true });
  // An answer Pouch cannot read leaves it unknown whether the page was saved.
  state.respond = (method) => (method === "POST" ? Response.json({}) : list());
  const { id } = await send("saveArticle", { url: "https://a.example/waiting", title: "Waiting" });
  const pending = async () =>
    ((await send("getPopupState")).pendingSaves as Record<string, unknown>)[String(id)];
  await Bun.sleep(20);
  expect(await pending()).toMatchObject({ needsAttention: true });
  state.granted = false;
  await fire("alarm", { name: "refresh" });

  state.granted = true;
  let posts = 0;
  state.respond = (method) => {
    if (method !== "POST") return list();
    posts++;
    return Response.json({
      result: true,
      item: { ...item, _id: 2, link: "https://a.example/waiting" },
    });
  };
  await send("saveSettings", raindrop("waiting"));
  await until(() => posts === 1);
});
