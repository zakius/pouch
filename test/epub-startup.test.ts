import { expect, spyOn, test } from "bun:test";
import { send, tab, until } from "./helpers/background";
import * as store from "../src/utils/content-store";

test("the first capture and popup wait for initialization of the content owner", async () => {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => (release = resolve));
  const initialUrl = tab.url;
  let owner: string | undefined;
  const scripts: string[] = [];
  const copies = new Set<string>();
  const getOwner = spyOn(store, "getStoredContentOwner").mockImplementation(async () => owner);
  const setOwner = spyOn(store, "setStoredContentOwner").mockImplementation(
    async (next, options) => {
      await ready;
      if (options.clear) copies.clear();
      owner = next;
    },
  );
  const put = spyOn(store, "putStoredContent").mockImplementation(async ([url]) => {
    copies.add(url);
  });
  const list = spyOn(store, "listStoredContentKeys").mockImplementation(async () => [...copies]);
  Object.assign(browser.tabs, {
    executeScript: async (_id: number, { file }: { file: string }) => {
      scripts.push(file);
      if (!file.endsWith("extract.js")) return [];
      return [{ pageUrl: tab.url, html: "<p>Body</p>", text: "Body" }];
    },
  });
  try {
    await import("../src/background/background");
    const saving = send("saveArticle", tab);
    const popup = send("getPopupState");
    await until(() => scripts.length === 3 && setOwner.mock.calls.length > 0);
    expect(scripts).toEqual([
      "/vendor/Readability.js",
      "/vendor/Readability-readerable.js",
      "/content/extract.js",
    ]);
    expect(put).not.toHaveBeenCalled();
    expect(list).not.toHaveBeenCalled();
    release();
    await saving;
    expect((await popup).epubOwner).toBe(owner);
    expect(owner).toMatch(/^articles:/);
    expect((await send("getPopupState")).epubUrls).toEqual([tab.url]);

    // A settings change can leave the database owned by another account if
    // its transaction fails. Neither list nor overwrite that account's copies.
    owner = "articles:another";
    tab.url = "https://a.example/2";
    const snapshot = await send("getPopupState");
    expect(snapshot.epubOwner).toBeUndefined();
    expect(snapshot.epubUrls).toBeUndefined();
    expect(await send("saveArticle", tab)).toMatchObject({ url: tab.url });
    expect(put).toHaveBeenCalledTimes(1);
  } finally {
    release();
    tab.url = initialUrl;
    for (const mock of [getOwner, setOwner, put, list]) mock.mockRestore();
  }
});
