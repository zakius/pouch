import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { Effect } from "effect";
import * as factory from "../src/utils/adapter-factory";
import {
  ArticlesRepository,
  getAccountStorageKeys,
  removeStaleAccountKeys,
} from "../src/background/articles-repository";
import {
  TimeoutFailure,
  runOperation,
  type EffectAdapter,
} from "../src/background/api/effect-adapter";
import type { Article } from "../src/types/common";
import {
  POPUP_PAGE_SIZE,
  POPUP_PREVIEW_KEY,
  newestArticles,
  type PopupPreview,
} from "../src/utils/popup-preview";
import { DEFAULT_SETTINGS } from "../src/utils/settings";

const originalBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");

function article(id: number | string, day: number): Article {
  return {
    id,
    url: `https://example.com/${id}`,
    title: `Article ${id}`,
    created_at: new Date(Date.UTC(2026, 0, day)).toISOString(),
  };
}

function setupBrowser(initial: Record<string, unknown>) {
  const storage: Record<string, unknown> = { ...initial };
  const writes: Record<string, unknown>[] = [];
  Object.assign(globalThis, {
    browser: {
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (names: string | string[] | null) => {
            if (names === null) return { ...storage };
            const out: Record<string, unknown> = {};
            for (const k of typeof names === "string" ? [names] : names)
              if (k in storage) out[k] = storage[k];
            return out;
          },
          set: async (values: Record<string, unknown>) => {
            writes.push(values);
            Object.assign(storage, values);
          },
          remove: async (names: string | string[]) => {
            for (const k of typeof names === "string" ? [names] : names) delete storage[k];
          },
        },
      },
      idle: { queryState: async () => "active" },
    },
  });
  return { storage, writes };
}

function mockAdapter(overrides: Partial<EffectAdapter>) {
  const adapter: EffectAdapter = {
    saveArticle: () => Effect.die("unexpected save"),
    deleteArticle: () => Effect.void,
    sync: () => Effect.succeed({ articles: [], mode: "overwrite" }),
    testConnection: Effect.succeed(true as const),
    ...overrides,
  };
  spyOn(factory, "getReadyAdapter").mockReturnValue(Effect.succeed(adapter));
}

afterEach(() => {
  mock.restore();
  if (originalBrowser) Object.defineProperty(globalThis, "browser", originalBrowser);
  else Reflect.deleteProperty(globalThis, "browser");
});

test("newestArticles matches a stable newest-first sort", () => {
  const days = [3, 9, 9, 1, 12, 5, 9, 7, 2, 12, 8, 4, 6, 11, 10, 3];
  const articles = days.map((day, i) => article(i, day));
  const sorted = [...articles].sort((a, b) =>
    b.created_at > a.created_at ? 1 : b.created_at < a.created_at ? -1 : 0,
  );
  expect(newestArticles(articles)).toEqual(sorted.slice(0, POPUP_PAGE_SIZE));
  expect(newestArticles(articles.slice(0, 3))).toEqual([articles[1], articles[2], articles[0]]);
});

test("every commit stores the popup's first page with its pending-save statuses", async () => {
  const keys = getAccountStorageKeys(DEFAULT_SETTINGS);
  const older = Array.from({ length: 12 }, (_, i) => article(i + 1, i + 1));
  const { storage } = setupBrowser({ [keys.articles]: older });
  mockAdapter({ saveArticle: () => Effect.fail(new TimeoutFailure("save", 5000)) });
  const repo = new ArticlesRepository(undefined, {
    maxRetries: 0,
    deleteMaxRetries: 0,
    baseDelayMs: 1,
    maxDelayMs: 1,
    outboxBaseDelayMs: 60_000,
    outboxMaxDelayMs: 60_000,
  });
  repo.initialize(DEFAULT_SETTINGS);

  const { article: saved, done } = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/new", title: "New" }, () => {}),
  );
  await runOperation(done);

  const preview = storage[POPUP_PREVIEW_KEY] as PopupPreview;
  expect(preview.account).toBe(keys.articles);
  expect(preview.total).toBe(13);
  expect(preview.articles.map((a) => a.id)).toEqual(
    (await runOperation(repo.getAllSortedArticles)).slice(0, POPUP_PAGE_SIZE).map((a) => a.id),
  );
  expect(preview.articles[0]?.id).toBe(saved.id);
  expect(Object.keys(preview.pendingSaves)).toEqual([String(saved.id)]);

  await runOperation(repo.deleteArticleOptimistic(saved.id, () => {}));
  const afterDelete = storage[POPUP_PREVIEW_KEY] as PopupPreview;
  expect(afterDelete.total).toBe(12);
  expect(afterDelete.articles[0]?.id).toBe(12);
  expect(afterDelete.pendingSaves).toEqual({});
});

test("refreshPopupPreview writes a missing or outdated preview and leaves a current one alone", async () => {
  const keys = getAccountStorageKeys(DEFAULT_SETTINGS);
  const { storage, writes } = setupBrowser({ [keys.articles]: [article(1, 1), article(2, 2)] });
  const repo = new ArticlesRepository();
  repo.initialize(DEFAULT_SETTINGS);

  await runOperation(repo.refreshPopupPreview(undefined));
  expect(storage[POPUP_PREVIEW_KEY]).toEqual({
    account: keys.articles,
    articles: [article(2, 2), article(1, 1)],
    total: 2,
    pendingSaves: {},
  });
  expect(writes).toHaveLength(1);

  await runOperation(repo.refreshPopupPreview(storage[POPUP_PREVIEW_KEY]));
  expect(writes).toHaveLength(1);
});

test("an account change removes another account's popup preview", async () => {
  const current = getAccountStorageKeys(DEFAULT_SETTINGS);
  const other = getAccountStorageKeys({ ...DEFAULT_SETTINGS, backend: "karakeep" });
  const preview = (account: string): PopupPreview => ({
    account,
    articles: [],
    total: 0,
    pendingSaves: {},
  });
  const { storage } = setupBrowser({ [POPUP_PREVIEW_KEY]: preview(other.articles) });
  await runOperation(removeStaleAccountKeys(DEFAULT_SETTINGS));
  expect(POPUP_PREVIEW_KEY in storage).toBe(false);

  storage[POPUP_PREVIEW_KEY] = preview(current.articles);
  await runOperation(removeStaleAccountKeys(DEFAULT_SETTINGS));
  expect(storage[POPUP_PREVIEW_KEY]).toEqual(preview(current.articles));
});
