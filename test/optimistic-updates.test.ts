import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import * as factory from "../src/utils/adapter-factory";
import {
  ArticlesRepository,
  getAccountStorageKeys,
  isOptimisticId,
  type CacheChangeEvent,
} from "../src/background/articles-repository";
import {
  CredentialsFailure,
  HttpFailure,
  NetworkFailure,
  TimeoutFailure,
  runOperation,
  type EffectAdapter,
} from "../src/background/api/effect-adapter";
import { requestJson } from "../src/background/api/effect-api-client";
import type { Article } from "../src/types/common";
import { resetFilterListSources, setFilterListSources } from "../src/utils/filter-list-manager";
import { DEFAULT_SETTINGS, type Settings } from "../src/utils/settings";
import { storedArticles } from "./helpers/stored-articles";

const originalBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");
const flush = () => Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeArticle(id: number | string, url: string, title = url): Article {
  return { id, url, title, created_at: "2026-01-01T00:00:00.000Z" };
}

function setupBrowser(initialArticles: Article[] = [], settings: Settings = DEFAULT_SETTINGS) {
  const keys = getAccountStorageKeys(settings);
  const storage: Record<string, unknown> = {
    [keys.articles]: initialArticles,
  };
  Object.assign(globalThis, {
    browser: {
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (names: string | string[] | null) => {
            if (names === null) return { ...storage };
            const list = typeof names === "string" ? [names] : names;
            const out: Record<string, unknown> = {};
            for (const k of list) if (k in storage) out[k] = storage[k];
            return out;
          },
          set: async (values: Record<string, unknown>) => {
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
  return { storage, keys };
}

function mockAdapter(overrides: Partial<EffectAdapter>) {
  const adapter: EffectAdapter = {
    saveArticle: () => Effect.succeed(makeArticle(999, "https://example.com/default")),
    deleteArticle: () => Effect.void,
    sync: () => Effect.succeed({ articles: [], mode: "overwrite" }),
    testConnection: Effect.succeed(true as const),
    ...overrides,
  };
  return spyOn(factory, "getReadyAdapter").mockReturnValue(Effect.succeed(adapter));
}

beforeEach(() => {
  setFilterListSources([{ name: "empty", url: "data:text/plain,! empty" }]);
});

afterEach(() => {
  mock.restore();
  resetFilterListSources();
  if (originalBrowser) Object.defineProperty(globalThis, "browser", originalBrowser);
  else Reflect.deleteProperty(globalThis, "browser");
});

test("requestJson retries transient 5xx and network failures with exponential backoff and fails fast on 403", async () => {
  setupBrowser();
  let calls = 0;
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async () => {
    calls++;
    if (calls === 1) throw new TypeError("offline");
    if (calls === 2) return new Response("bad gateway", { status: 502 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(
        requestJson({
          operation: "test.transient",
          url: "https://example.com/api",
          transientRetries: 3,
          transientDelayMs: 100,
        }),
      );
      yield* flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      yield* TestClock.adjust(100);
      yield* flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      yield* TestClock.adjust(200);
      yield* flush();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result).toEqual({ ok: true });

  // Non-transient 403 fails immediately without retrying.
  fetchMock.mockClear();
  fetchMock.mockResolvedValue(new Response("Forbidden", { status: 403 }));
  const err = await runOperation(
    requestJson({
      operation: "test.forbidden",
      url: "https://example.com/api",
      transientRetries: 3,
      transientDelayMs: 100,
    }),
  ).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(CredentialsFailure);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("saveArticleOptimistic writes to local cache immediately, retries transient failures, and reconciles real ID", async () => {
  const { storage, keys } = setupBrowser();
  const remoteGate = deferred<void>();
  let attempts = 0;
  mockAdapter({
    saveArticle: (article) =>
      Effect.gen(function* () {
        attempts++;
        yield* Effect.promise(() => remoteGate.promise);
        if (attempts === 1) return yield* Effect.fail(new NetworkFailure("save"));
        if (attempts === 2) return yield* Effect.fail(new HttpFailure("save", 503));
        return makeArticle(42, article.url, "Server Title");
      }),
  });

  const events: CacheChangeEvent[] = [];
  const repo = new ArticlesRepository(undefined, { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 5 });
  repo.initialize(DEFAULT_SETTINGS);
  repo.onCacheChange((e) => events.push(e));

  const { article, optimistic, done } = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/new", title: "Local Title" }),
  );
  expect(optimistic).toBe(true);
  expect(isOptimisticId(article.id)).toBe(true);
  // Immediately visible in cache and persisted to storage BEFORE remote returns.
  expect(storedArticles(storage, keys).map((a) => a.id)).toEqual([article.id]);
  expect((await runOperation(repo.findSaved("https://example.com/new")))?.id).toBe(article.id);

  remoteGate.resolve();
  await runOperation(done);

  expect(attempts).toBe(3);
  const cached = await runOperation(repo.getAllArticles);
  expect(cached).toHaveLength(1);
  expect(cached[0]?.id).toBe(42);
  expect(cached[0]?.title).toBe("Server Title");
  expect(storedArticles(storage, keys)[0]?.id).toBe(42);
  expect(events.map((e) => e.type)).toEqual(["optimisticSave", "reconciledSave"]);
});

test("saveArticleOptimistic keeps article locally in durable outbox on outage, survives restart, and syncs on flush", async () => {
  const existing = makeArticle(1, "https://example.com/existing", "Existing");
  const { storage, keys } = setupBrowser([existing]);
  let attempts = 0;
  let online = false;
  mockAdapter({
    sync: () => Effect.succeed({ mode: "overwrite", articles: [existing] }),
    saveArticle: (article) =>
      Effect.suspend(() => {
        attempts++;
        if (!online) return Effect.fail(new TimeoutFailure("save", 5000));
        return Effect.succeed(makeArticle(99, article.url, "Synced After Outage"));
      }),
  });

  const events: CacheChangeEvent[] = [];
  const failures: Error[] = [];
  const repo = new ArticlesRepository(undefined, {
    maxRetries: 2,
    baseDelayMs: 1,
    maxDelayMs: 5,
    outboxBaseDelayMs: 1,
    outboxMaxDelayMs: 10,
  });
  repo.initialize(DEFAULT_SETTINGS);
  repo.onCacheChange((e) => events.push(e));

  const { article, done } = await runOperation(
    repo.saveArticleOptimistic(
      { url: "https://example.com/offline", title: "Saved Offline" },
      (err) => failures.push(err),
    ),
  );
  expect(isOptimisticId(article.id)).toBe(true);
  await runOperation(done);

  // Initial attempt + 2 fast retries = 3 attempts, then deferred (NOT rolled back, NOT lost!).
  expect(attempts).toBe(3);
  expect(failures).toHaveLength(0); // Transient deferrals don't spam permanent-error alerts.
  expect((await runOperation(repo.getAllArticles)).map((a) => a.url)).toContain(
    "https://example.com/offline",
  );
  expect(storedArticles(storage, keys).map((a) => a.url)).toContain("https://example.com/offline");
  expect(storage[keys.pendingSaves]).toHaveLength(1);
  expect(events.map((e) => e.type)).toEqual(["optimisticSave", "saveDeferred"]);

  // Simulate worker restart / browser restart: a brand-new repository reads storage.local and flushes once online.
  online = true;
  const restartedRepo = new ArticlesRepository(undefined, {
    maxRetries: 1,
    baseDelayMs: 1,
    maxDelayMs: 5,
    outboxBaseDelayMs: 1,
    outboxMaxDelayMs: 10,
  });
  restartedRepo.initialize(DEFAULT_SETTINGS);
  const flushed = await runOperation(restartedRepo.flushPendingSaves({ force: true }));
  expect(flushed).toEqual({ remaining: 0, needsRetryAlarm: false });
  expect((await runOperation(restartedRepo.getAllArticles)).map((a) => a.id).sort()).toEqual([
    1, 99,
  ]);
  expect(storage[keys.pendingSaves]).toEqual([]);
});

test("saveArticleOptimistic keeps article locally on permanent auth error until fixed or deleted locally", async () => {
  const { storage, keys } = setupBrowser();
  let authFixed = false;
  let deleteCalls = 0;
  mockAdapter({
    saveArticle: (article) =>
      Effect.suspend(() =>
        authFixed
          ? Effect.succeed(makeArticle(123, article.url, "Recovered Auth"))
          : Effect.fail(new CredentialsFailure("save", false)),
      ),
    deleteArticle: () =>
      Effect.sync(() => {
        deleteCalls++;
      }),
  });

  const attentionErrors: Error[] = [];
  const repo = new ArticlesRepository(undefined, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 });
  repo.initialize(DEFAULT_SETTINGS);

  const first = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/auth1", title: "Keep Me" }, (err) =>
      attentionErrors.push(err),
    ),
  );
  await runOperation(first.done);

  // Kept locally with needsAttention=true (never dropped!), and alerts the user.
  expect(attentionErrors).toHaveLength(1);
  expect((await runOperation(repo.getAllArticles)).map((a) => a.id)).toEqual([first.article.id]);
  const statuses = await runOperation(repo.getPendingSaveStatuses);
  expect(statuses[String(first.article.id)]?.needsAttention).toBe(true);

  // Save a second item and delete it while local-only -> removes from cache + outbox with zero remote DELETE.
  const second = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/auth2", title: "Drop Locally" }),
  );
  await runOperation(second.done);
  await runOperation(repo.deleteArticleOptimistic(second.article.id));
  expect(deleteCalls).toBe(0);
  expect(storedArticles(storage, keys).map((a) => a.id)).toEqual([first.article.id]);

  // Fix credentials and flush with includeNeedsAttention=true -> syncs first item to server!
  authFixed = true;
  const flushed = await runOperation(
    repo.flushPendingSaves({ force: true, includeNeedsAttention: true }),
  );
  expect(flushed).toEqual({ remaining: 0, needsRetryAlarm: false });
  expect((await runOperation(repo.getAllArticles)).map((a) => a.id)).toEqual([123]);
});

test("deleteArticleOptimistic removes immediately, retries transient errors, and rolls back on permanent failure", async () => {
  const a1 = makeArticle(10, "https://example.com/10", "Ten");
  const a2 = makeArticle(20, "https://example.com/20", "Twenty");
  const { storage, keys } = setupBrowser([a1, a2]);

  // First test: transient 503 followed by 404 after unknown outcome succeeds cleanly.
  let delAttempts = 0;
  mockAdapter({
    deleteArticle: () =>
      Effect.suspend(() => {
        delAttempts++;
        if (delAttempts === 1) {
          return Effect.fail(
            new NetworkFailure("delete").withMutation({
              remoteOperation: "delete",
              remoteOutcome: "unknown",
            }),
          );
        }
        return Effect.fail(new HttpFailure("delete", 404));
      }),
  });

  const repo = new ArticlesRepository(undefined, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 });
  repo.initialize(DEFAULT_SETTINGS);

  const firstDel = await runOperation(repo.deleteArticleOptimistic(10));
  expect(storedArticles(storage, keys).map((a) => a.id)).toEqual([20]);
  await runOperation(firstDel.done);
  expect(delAttempts).toBe(2);
  expect((await runOperation(repo.getAllArticles)).map((a) => a.id)).toEqual([20]);

  // Second test: non-transient 403 fails fast without retrying and restores article 20.
  let permAttempts = 0;
  mock.restore();
  mockAdapter({
    deleteArticle: () =>
      Effect.suspend(() => {
        permAttempts++;
        return Effect.fail(new CredentialsFailure("delete", false));
      }),
  });
  const repo2 = new ArticlesRepository(undefined, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 });
  repo2.initialize(DEFAULT_SETTINGS);
  const events: CacheChangeEvent[] = [];
  const failures: Error[] = [];
  repo2.onCacheChange((e) => events.push(e));

  const secondDel = await runOperation(
    repo2.deleteArticleOptimistic(20, (err) => failures.push(err)),
  );
  expect(storedArticles(storage, keys).map((a) => a.id)).toEqual([]);
  await runOperation(secondDel.done);

  expect(permAttempts).toBe(1);
  expect(failures).toHaveLength(1);
  expect((await runOperation(repo2.getAllArticles)).map((a) => a.id)).toEqual([20]);
  expect(storedArticles(storage, keys).map((a) => a.id)).toEqual([20]);
  expect(events.map((e) => e.type)).toEqual(["optimisticDelete", "rollbackDelete"]);
});

for (const reused of [true, false])
  test(`cancelled POST cleans up only newly created records (reused=${reused})`, async () => {
    const { storage, keys } = setupBrowser();
    const postStarted = deferred<void>();
    const releasePost = deferred<void>();
    const deletedIds: (number | string)[] = [];

    mockAdapter({
      saveArticle: (article) =>
        Effect.gen(function* () {
          postStarted.resolve();
          yield* Effect.promise(() => releasePost.promise);
          return { ...makeArticle(777, article.url, article.title), reused };
        }),
      deleteArticle: (id) =>
        Effect.sync(() => {
          deletedIds.push(id);
        }),
    });

    const repo = new ArticlesRepository(undefined, {
      maxRetries: 1,
      baseDelayMs: 1,
      maxDelayMs: 5,
    });
    repo.initialize(DEFAULT_SETTINGS);

    const save = await runOperation(
      repo.saveArticleOptimistic({ url: "https://example.com/race", title: "Race" }),
    );
    await postStarted.promise;

    // User deletes the optimistic article while POST is still in flight.
    await runOperation(repo.deleteArticleOptimistic(save.article.id));
    expect(storedArticles(storage, keys)).toEqual([]);

    releasePost.resolve();
    await runOperation(repo.waitForPendingMutations);

    expect(deletedIds).toEqual(reused ? [] : [777]);
    expect(await runOperation(repo.getAllArticles)).toEqual([]);
    expect(storedArticles(storage, keys)).toEqual([]);
  });

test("deleting by reconciled optimistic ID alias resolves to the real server ID", async () => {
  setupBrowser();
  const deletedIds: (number | string)[] = [];
  mockAdapter({
    saveArticle: (article) => Effect.succeed(makeArticle(505, article.url, article.title)),
    deleteArticle: (id) =>
      Effect.sync(() => {
        deletedIds.push(id);
      }),
  });

  const repo = new ArticlesRepository(undefined, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5 });
  repo.initialize(DEFAULT_SETTINGS);

  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/alias", title: "Alias" }),
  );
  await runOperation(save.done);
  expect((await runOperation(repo.getAllArticles))[0]?.id).toBe(505);

  // Stale caller deletes using the old optimistic ID after reconciliation already happened.
  const del = await runOperation(repo.deleteArticleOptimistic(save.article.id));
  await runOperation(del.done);

  expect(deletedIds).toEqual([505]);
  expect(await runOperation(repo.getAllArticles)).toEqual([]);
});

test("delete-then-save on the same URL executes remotely in strict causal order", async () => {
  const existing = makeArticle(88, "https://example.com/causal", "Causal");
  setupBrowser([existing]);
  const deleteStarted = deferred<void>();
  const releaseDelete = deferred<void>();
  const remoteOrder: string[] = [];

  mockAdapter({
    deleteArticle: (id) =>
      Effect.gen(function* () {
        remoteOrder.push(`delete:start:${id}`);
        deleteStarted.resolve();
        yield* Effect.promise(() => releaseDelete.promise);
        remoteOrder.push(`delete:end:${id}`);
      }),
    saveArticle: (article) =>
      Effect.sync(() => {
        remoteOrder.push(`save:${article.url}`);
        return makeArticle(89, article.url, article.title);
      }),
  });

  const repo = new ArticlesRepository(undefined, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5 });
  repo.initialize(DEFAULT_SETTINGS);

  const del = await runOperation(repo.deleteArticleOptimistic(88));
  await deleteStarted.promise;

  // Immediately re-save the same URL while DELETE is still in flight.
  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/causal", title: "Causal" }),
  );
  expect((await runOperation(repo.getAllArticles)).map((a) => a.url)).toEqual([
    "https://example.com/causal",
  ]);

  releaseDelete.resolve();
  await Promise.all([runOperation(del.done), runOperation(save.done)]);

  expect(remoteOrder).toEqual([
    "delete:start:88",
    "delete:end:88",
    "save:https://example.com/causal",
  ]);
  expect((await runOperation(repo.getAllArticles)).map((a) => a.id)).toEqual([89]);
});

test("overwrite sync preserves in-flight optimistic saves and keeps in-flight optimistic deletes removed", async () => {
  const keep = makeArticle("s1", "https://example.com/keep", "Keep");
  const deleting = makeArticle("s2", "https://example.com/del", "Deleting");
  setupBrowser([keep, deleting]);

  const remoteGate = deferred<void>();
  mockAdapter({
    saveArticle: (article) =>
      Effect.gen(function* () {
        yield* Effect.promise(() => remoteGate.promise);
        return makeArticle("s3", article.url, article.title);
      }),
    deleteArticle: () => Effect.promise(() => remoteGate.promise),
    sync: () =>
      Effect.succeed({
        articles: [keep, deleting],
        mode: "overwrite" as const,
      }),
  });

  const repo = new ArticlesRepository(undefined, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 5 });
  repo.initialize(DEFAULT_SETTINGS);

  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/new-opt", title: "Optimistic New" }),
  );
  const del = await runOperation(repo.deleteArticleOptimistic("s2"));

  // Overwrite sync runs while BOTH optimistic save and optimistic delete are still in flight!
  await runOperation(repo.syncWithAPI({ mode: "overwrite" }));

  const duringSyncIds = (await runOperation(repo.getAllArticles)).map((a) => a.id);
  expect(duringSyncIds).toContain("s1");
  expect(duringSyncIds).toContain(save.article.id);
  expect(duringSyncIds).not.toContain("s2");

  remoteGate.resolve();
  await Promise.all([runOperation(save.done), runOperation(del.done)]);

  const finalIds = (await runOperation(repo.getAllArticles)).map((a) => a.id).sort();
  expect(finalIds).toEqual(["s1", "s3"]);
});

test("overwrite sync preserves unsynced outbox saves and reconciles any that appear in the server snapshot", async () => {
  const existing = makeArticle("s1", "https://example.com/existing", "Existing");
  setupBrowser([existing]);

  const syncedFromServer = makeArticle("s99", "https://example.com/already-on-server", "On Server");
  mockAdapter({
    saveArticle: () => Effect.fail(new NetworkFailure("save")),
    sync: () =>
      Effect.succeed({
        articles: [existing, syncedFromServer],
        mode: "overwrite" as const,
      }),
  });

  const repo = new ArticlesRepository(undefined, {
    maxRetries: 0,
    baseDelayMs: 1,
    maxDelayMs: 5,
    outboxBaseDelayMs: 60_000,
  });
  repo.initialize(DEFAULT_SETTINGS);

  const localOnly = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/still-local", title: "Still Local" }),
  );
  const alreadyOnServer = await runOperation(
    repo.saveArticleOptimistic({
      url: "https://example.com/already-on-server",
      title: "On Server",
    }),
  );
  await Promise.all([runOperation(localOnly.done), runOperation(alreadyOnServer.done)]);

  const beforeSyncStatuses = await runOperation(repo.getPendingSaveStatuses);
  expect(Object.keys(beforeSyncStatuses).sort()).toEqual(
    [String(localOnly.article.id), String(alreadyOnServer.article.id)].sort(),
  );
  expect(beforeSyncStatuses[String(localOnly.article.id)]?.needsAttention).toBe(false);

  await runOperation(repo.syncWithAPI({ mode: "overwrite" }));

  const articles = await runOperation(repo.getAllArticles);
  expect(articles.map((a) => a.url).sort()).toEqual([
    "https://example.com/already-on-server",
    "https://example.com/existing",
    "https://example.com/still-local",
  ]);
  expect(articles.find((a) => a.url === "https://example.com/already-on-server")?.id).toBe("s99");
  expect(articles.find((a) => a.url === "https://example.com/still-local")?.id).toBe(
    localOnly.article.id,
  );

  // Only the still-local item remains in the outbox; the one seen in the server snapshot reconciled.
  const remainingPending = await runOperation(repo.getPendingSaveStatuses);
  expect(Object.keys(remainingPending)).toEqual([String(localOnly.article.id)]);
  expect(remainingPending[String(localOnly.article.id)]?.needsAttention).toBe(false);
});

for (const action of ["cancel", "overlap"]) {
  test(`retry batch revalidates later saves after ${action}`, async () => {
    setupBrowser();
    const started = deferred(),
      release = deferred();
    const calls: string[] = [];
    let online = false;
    mockAdapter({
      saveArticle: (a) =>
        Effect.suspend(() => {
          if (!online) return Effect.fail(new TimeoutFailure("save", 5000));
          calls.push(a.url);
          const id = calls.length;
          if (id === 1) started.resolve();
          return Effect.promise(async () => {
            await release.promise;
            return makeArticle(id, a.url);
          });
        }),
    });
    const repo = new ArticlesRepository(undefined, { maxRetries: 0 });
    repo.initialize(DEFAULT_SETTINGS);
    const save = (s: string) =>
      runOperation(repo.saveArticleOptimistic({ url: "https://example.com/" + s, title: s }));
    const a = await save("a");
    await runOperation(a.done);
    const b = await save("b");
    await runOperation(b.done);
    online = true;
    const retry = () => runOperation(repo.flushPendingSaves({ force: true }));
    const first = retry();
    await started.promise;
    if (action === "cancel") await runOperation(repo.deleteArticleOptimistic(b.article.id));
    const second = action === "overlap" ? retry() : null;
    await runOperation(flush());
    release.resolve();
    await Promise.all([first, second]);
    expect(calls).toEqual(
      action === "cancel"
        ? ["https://example.com/a"]
        : ["https://example.com/a", "https://example.com/b"],
    );
  });
}

test("concurrent saves reserve one local entry and submit once", async () => {
  setupBrowser();
  let calls = 0;
  mockAdapter({ saveArticle: (a) => Effect.sync(() => makeArticle(++calls, a.url)) });
  const repo = new ArticlesRepository();
  repo.initialize(DEFAULT_SETTINGS);
  const save = () =>
    runOperation(repo.saveArticleOptimistic({ url: "https://example.com/a", title: "A" }));
  await Promise.all([save(), save()]);
  await runOperation(repo.waitForPendingMutations);
  expect(calls).toBe(1);
});

test("restart reconciles a committed remote save before replaying the outbox", async () => {
  const { storage, keys } = setupBrowser();
  const url = "https://example.com/interrupted";
  const article = makeArticle("pending:interrupted", url);
  storage[keys.pendingSaves] = [
    { article, optimisticId: article.id, saving: { url, title: url }, attempts: 0, nextRetryAt: 0 },
  ];
  let calls = 0;
  mockAdapter({
    sync: () => Effect.succeed({ mode: "overwrite", articles: [makeArticle(88, url)] }),
    saveArticle: () => Effect.sync(() => makeArticle(++calls, url)),
  });
  const repo = new ArticlesRepository();
  repo.initialize(DEFAULT_SETTINGS);
  await runOperation(repo.flushPendingSaves({ force: true }));
  expect(calls).toBe(0);
  expect(storage[keys.pendingSaves]).toEqual([]);
});

test("restart verifies an interrupted delete without resending it", async () => {
  const article = makeArticle(1, "https://example.com/a");
  const { storage, keys } = setupBrowser([article]);
  const release = deferred();
  let deletes = 0;
  let mode;
  mockAdapter({
    deleteArticle: () =>
      Effect.promise(async () => {
        deletes++;
        await release.promise;
      }),
    sync: (options) => {
      mode = options?.mode;
      return Effect.succeed({ mode: "overwrite", articles: [article] });
    },
  });
  const repo = new ArticlesRepository();
  repo.initialize(DEFAULT_SETTINGS);
  const deleting = await runOperation(repo.deleteArticleOptimistic(1));
  const restarted = new ArticlesRepository();
  restarted.initialize(DEFAULT_SETTINGS);
  try {
    await runOperation(restarted.syncWithAPI({ mode: "update" }));
    expect(mode).toBe("overwrite");
    expect(storage[keys.verifyDeletes]).toBe(false);
    expect((await runOperation(restarted.getAllArticles))[0].id).toBe(1);
    expect(deletes).toBe(1);
  } finally {
    release.resolve();
    await runOperation(deleting.done);
  }
});

test("Raindrop verifies an uncertain delete without deleting again from Trash", async () => {
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    backend: "raindrop",
    apiConfig: { apiKey: "key" },
  };
  setupBrowser([makeArticle(10, "https://example.com/10")], settings);
  let attempts = 0;
  let reads = 0;
  mockAdapter({
    deleteArticle: () => {
      attempts++;
      return Effect.fail(
        new NetworkFailure("delete").withMutation({
          remoteOperation: "delete",
          remoteOutcome: "unknown",
        }),
      );
    },
    sync: () => {
      reads++;
      return Effect.succeed({ mode: "overwrite", articles: [] });
    },
  });
  const repo = new ArticlesRepository();
  repo.initialize(settings);
  const deletion = await runOperation(repo.deleteArticleOptimistic(10));
  await runOperation(deletion.done);
  expect(attempts).toBe(1);
  expect(reads).toBe(1);
  expect(await runOperation(repo.getAllArticles)).toEqual([]);
});
