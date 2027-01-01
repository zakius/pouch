import { beforeEach, expect, test } from "bun:test";
import { prepareEpubCollection } from "../src/popup/epub-export";
import { articleContentUrls, EpubSelection } from "../src/popup/epub-selection";
import type { Article } from "../src/types/common";
import { ContentOwnerChanged, resetStoredContentForTests } from "../src/utils/content-store";

const articles: Article[] = Array.from({ length: 15 }, (_, index) => ({
  id: String(index),
  url: `https://example.com/${index}`,
  title: `Article ${index}`,
  created_at: new Date(Date.UTC(2026, 0, 20 - index)).toISOString(),
}));
const keys = new Set(articles.map((a) => a.url));
const owner = "articles:local";
const marker = "__pouchContentOwner";
const records = new Map<string, unknown>();
let reads: string[];
let selection: EpubSelection;

// Each readonly transaction sees one snapshot. Simulate a change between
// reading the articles and the final check without changing the first snapshot.
function request(result: unknown) {
  const req = { result, error: result, onsuccess: () => {}, onerror: () => {} };
  queueMicrotask(() => (result instanceof Error ? req.onerror() : req.onsuccess()));
  return req;
}

let afterSnapshot: (() => void) | undefined;
const db = {
  transaction() {
    const snapshot = new Map(records);
    afterSnapshot?.();
    return {
      objectStore: () => ({
        get(key: string) {
          reads.push(key);
          return request(snapshot.get(key));
        },
      }),
    };
  },
};

beforeEach(() => {
  Object.assign(globalThis, { indexedDB: { open: () => request(db) } });
  resetStoredContentForTests();
  reads = [];
  afterSnapshot = undefined;
  records.clear();
  records.set(marker, { owner });
  selection = new EpubSelection(owner);
});

test("selection adds all eligible results across pages without reading bodies", () => {
  const eligible = new Set(keys);
  eligible.delete(articles[4].url);
  selection.set(articles[1], true);
  selection.addResults(
    articles.filter((_, i) => i % 2 === 0),
    eligible,
  );
  expect(selection.size).toBe(8);
  expect(selection.has(articles[1])).toBe(true);
  expect(selection.has(articles[4])).toBe(false);
  expect(selection.has(articles[14])).toBe(true);
  selection.addResults(articles, eligible);
  expect(selection.size).toBe(14);
  selection.clear();
  expect(selection.size).toBe(0);
  expect(reads).toEqual([]);
});

test("ID reconciliation keeps the selection and missing entries remain identifiable", () => {
  const pending = { ...articles[1], id: "local-pending:1" };
  selection.set(articles[2], true);
  selection.set(pending, true);
  selection.reconcile(pending.id, { ...pending, id: "pending:11" });
  selection.reconcile("pending:11", articles[1]);
  expect(selection.ordered(articles)).toEqual({
    selected: [articles[1], articles[2]],
    missing: [],
  });
  expect(selection.ordered([articles[2]])).toEqual({
    selected: [articles[2]],
    missing: [articles[1]],
  });
});

test("resolves URL variants, keeps the first alias's title and reads its primary only once", async () => {
  const first = { ...articles[0], canonicalGivenUrl: "https://example.com/alias" };
  const second = { ...articles[1], givenUrl: "https://example.com/other" };
  const primary = articles[2];
  const all = [first, second, primary];
  const capture = { html: "<p>Body</p>", text: "Body", capturedAt: "2026-02-01T12:00:00Z" };
  records.set(first.canonicalGivenUrl, { aliasOf: primary.url });
  records.set(primary.url, { ...capture, url: primary.url });
  records.set(second.givenUrl, { ...capture, url: second.givenUrl, title: "From capture" });
  selection.addResults([...all].reverse(), new Set(all.flatMap(articleContentUrls)));
  const result = await prepareEpubCollection(selection, all);
  if ("missing" in result) throw new Error("Missing export");
  const zip = new TextDecoder().decode(result.bytes);
  expect(zip).toContain('<a href="chapter-001.xhtml">Article 0</a>');
  expect(zip).toContain('<a href="chapter-002.xhtml">From capture</a>');
  expect(zip).not.toContain("chapter-003");
  expect(reads.filter((key) => key === primary.url)).toHaveLength(1);
});

test("reports every missing article without exporting a partial issue", async () => {
  selection.addResults(articles.slice(0, 3), keys);
  records.set(articles[0].url, { url: articles[0].url, html: "<p>Ok</p>", text: "Ok" });
  records.set(articles[1].url, { aliasOf: "https://example.com/gone" });
  expect(await prepareEpubCollection(selection, articles)).toEqual({
    missing: articles.slice(1, 3),
    unavailableUrls: [articles[1].url, articles[2].url],
  });
  records.set(articles[1].url, new Error("Read failed"));
  await expect(prepareEpubCollection(selection, articles)).rejects.toThrow("Read failed");
  expect(selection.size).toBe(3);
});

test("refuses a stale owner both before reading and after generating the collection", async () => {
  selection.set(articles[0], true);
  records.set(marker, { owner: "other" });
  await expect(prepareEpubCollection(selection, articles)).rejects.toThrow(ContentOwnerChanged);
  expect(reads).toEqual([marker]);
  records.set(marker, { owner });
  records.set(articles[0].url, { url: articles[0].url, html: "<p>Ok</p>", text: "Ok" });
  afterSnapshot = () => records.set(marker, { owner: "other" });
  await expect(prepareEpubCollection(selection, articles)).rejects.toThrow(ContentOwnerChanged);
  expect(reads).toEqual([marker, marker, articles[0].url, marker]);
});
