import { expect, test } from "bun:test";
import { DEFAULT_SETTINGS } from "../src/utils/settings";
import { fire, local, send, state, sync, tab, until } from "./helpers/background";

test("a settings change that wakes Chromium's worker loads the new account's articles", async () => {
  Object.assign(sync, DEFAULT_SETTINGS, { backend: "raindrop", apiConfig: { apiKey: "new" } });
  state.respond = () =>
    Response.json({
      result: true,
      items: [{ _id: 1, title: "One", link: tab.url, created: "2026-01-01T00:00:00Z" }],
      count: 1,
    });
  const target = process.env.POUCH_TARGET;
  process.env.POUCH_TARGET = "chromium";
  Object.assign(browser.runtime, { onMessageExternal: { addListener: () => {} } });
  try {
    await import("../src/background/background");
  } finally {
    if (target === undefined) delete process.env.POUCH_TARGET;
    else process.env.POUCH_TARGET = target;
  }
  // Startup reads the new settings before the event that announces them arrives.
  await send("getPopupState");
  await fire("storage", { backend: { oldValue: "bookmarks", newValue: "raindrop" } }, "sync");
  await until(() => Object.keys(local).some((key) => key.startsWith("lastSyncTimestamp:")));
  expect((await send("getPopupState")).articles).toMatchObject([{ id: 1 }]);
});
