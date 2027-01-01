import { beforeEach, expect, test } from "bun:test";
import { openImageTab, takeImageSelection } from "../src/popup/kindle-tab";

const owner = "articles:local";
const id = "A".repeat(26);
const articles = [3, 2, 1].map((id) => ({
  id,
  title: `Article ${id}`,
  url: `https://example.org/${id}`,
  created_at: "",
}));
let session: Record<string, unknown>;
let current: number;
const tabId = 12;

beforeEach(() => {
  session = {};
  current = tabId;
  Object.assign(globalThis, {
    browser: {
      tabs: {
        create: async (params: object) => {
          expect(params).toEqual({ active: false, url: "about:blank" });
          return { id: tabId };
        },
        getCurrent: async () => ({ id: current }),
        update: async (id: number, params: object) => {
          expect(id).toBe(tabId);
          expect(params).toEqual({ active: true, url: "chrome-extension://test/popup/popup.html" });
          expect(session.kindleImageSelection).toBeDefined();
        },
      },
      runtime: { getURL: (path: string) => "chrome-extension://test/" + path },
      storage: {
        session: {
          set: async (values: object) => Object.assign(session, values),
          get: async () => ({ ...session }),
          remove: async (key: string) => delete session[key],
        },
      },
    },
  });
});

test("only the new tab receives the selection and reloading cannot repeat the send", async () => {
  await openImageTab(owner, id, [articles[2], articles[0]], true);
  expect(JSON.stringify(session)).not.toContain("example.org");
  expect(JSON.stringify(session)).not.toContain("Article ");
  current = tabId + 1;
  expect(await takeImageSelection(owner, id, articles)).toBeUndefined();
  current = tabId;
  expect(await takeImageSelection(owner, id, articles)).toEqual({
    selected: [articles[0], articles[2]],
    collection: true,
  });
  expect(session).toEqual({});
  expect(await takeImageSelection(owner, id, articles)).toBeUndefined();
});

test("an expired request, missing article, changed account or new pairing cancels the handoff", async () => {
  await openImageTab(owner, id, [articles[1]], false);
  expect(await takeImageSelection("other", id, articles)).toBeNull();
  await openImageTab(owner, id, [articles[1]], false);
  expect(await takeImageSelection(owner, "B".repeat(26), articles)).toBeNull();
  await openImageTab(owner, id, articles, true);
  expect(await takeImageSelection(owner, id, articles.slice(1))).toBeNull();
  await openImageTab(owner, id, articles, true);
  (session.kindleImageSelection as { expires: number }).expires = 0;
  expect(await takeImageSelection(owner, id, articles)).toBeNull();
  expect(session).toEqual({});
});
