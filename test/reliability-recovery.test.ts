import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  ArticlesRepository,
  getAccountStorageKeys,
} from "../src/background/articles-repository";
import { runOperation } from "../src/background/api/effect-adapter";
import { setFilterListSources } from "../src/utils/filter-list-manager";
import { DEFAULT_SETTINGS, type Settings } from "../src/utils/settings";

// The repository with the real adapters: what the user is left with after a server failure.
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const url = "https://s.example";
const backends = {
  raindrop: {
    apiConfig: { apiKey: "k" },
    serverError: { result: false, error: 500 },
    missing: () => json({ result: false, error: 404 }, 404),
    empty: { result: true, items: [], count: 0 },
  },
  karakeep: {
    apiConfig: { url, token: "t" },
    serverError: { code: "INTERNAL", message: "x" },
    missing: () => json({ code: "NOT_FOUND", message: "x" }, 404),
    empty: { bookmarks: [], nextCursor: null },
  },
  linkace: {
    apiConfig: { url, token: "t" },
    serverError: { message: "Server Error" },
    missing: () => json({ message: "No query results" }, 404),
    empty: { data: [], total: 0, last_page: 1 },
  },
  linkwarden: {
    apiConfig: { url, token: "t" },
    serverError: { response: "x" },
    missing: () => json({ response: "Collection is not accessible." }, 401),
    empty: { data: { links: [], nextCursor: null } },
  },
  instapaper: {
    apiConfig: { token: "t" },
    serverError: { error: { code: 500, message: "x" } },
    missing: () => json({ error: { code: 404, message: "x" } }, 404),
    empty: { bookmarks: [], total: 0 },
  },
};

const originalBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");
const originalFetch = globalThis.fetch;
const local: Record<string, unknown> = {};
Object.assign(globalThis, {
  browser: {
    permissions: { contains: async () => true },
    idle: { queryState: async () => "active" },
    storage: {
      local: {
        get: async (keys: string | string[]) =>
          Object.fromEntries([keys].flat().map((key) => [key, local[key]])),
        set: async (values: Record<string, unknown>) => {
          Object.assign(local, values);
        },
      },
    },
  },
});
setFilterListSources([{ name: "empty", url: "data:text/plain,! empty" }]);
const respond = (handler: (method: string) => Response) => {
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => handler(init?.method ?? "GET"),
    { preconnect: () => {} },
  );
};
const open = (backend: keyof typeof backends) => {
  const settings = {
    ...DEFAULT_SETTINGS,
    backend,
    apiConfig: backends[backend].apiConfig,
  } as Settings;
  local[getAccountStorageKeys(settings).articles] = [
    { id: 5, title: "Old", url: "https://a.example/old", created_at: "2026-01-01T00:00:00Z" },
  ];
  const repo = new ArticlesRepository(undefined, { baseDelayMs: 1, maxDelayMs: 1 });
  repo.initialize(settings);
  return repo;
};
beforeEach(() => {
  for (const key of Object.keys(local)) delete local[key];
});
afterAll(() => {
  globalThis.fetch = originalFetch;
  if (originalBrowser) Object.defineProperty(globalThis, "browser", originalBrowser);
  else Reflect.deleteProperty(globalThis, "browser");
});

for (const backend of Object.keys(backends) as (keyof typeof backends)[]) {
  const { serverError, missing, empty } = backends[backend];

  test(`${backend}: a JSON 5xx keeps the save on automatic retry`, async () => {
    let posts = 0;
    respond((method) => (method === "POST" ? (posts++, json(serverError, 500)) : json(empty)));
    const repo = open(backend);
    const save = await runOperation(
      repo.saveArticleOptimistic({ url: "https://a.example/new", title: "New" }),
    );
    await runOperation(save.done);
    expect(Object.values(await runOperation(repo.getPendingSaveStatuses))).toMatchObject([
      { needsAttention: false },
    ]);
    await runOperation(repo.flushPendingSaves({ force: true }));
    expect(posts).toBe(2);
  });

  test(`${backend}: an article deleted elsewhere can be removed`, async () => {
    respond((method) => (method === "DELETE" ? missing() : json(empty)));
    const repo = open(backend);
    const failures: Error[] = [];
    const removal = await runOperation(
      repo.deleteArticleOptimistic(5, (error) => failures.push(error)),
    );
    await runOperation(removal.done);
    expect(failures).toEqual([]);
    expect(await runOperation(repo.getAllArticles)).toEqual([]);
  });
}

test("saving a page again waits for its running delete, also after a redirect", async () => {
  const calls: string[] = [];
  let finishDelete!: () => void;
  const deleting = new Promise<void>((resolve) => (finishDelete = resolve));
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      if (!init?.method) return json({}); // The filter list.
      calls.push(init.method);
      if (init?.method === "DELETE") await deleting;
      return json({
        result: true,
        item: { _id: 6, title: "New", link: "https://a.example/short", created: "2026-01-01" },
      });
    },
    { preconnect: () => {} },
  );
  const repo = open("raindrop");
  (local[Object.keys(local)[0]] as { givenUrl?: string }[])[0].givenUrl = "https://a.example/short";
  const removal = await runOperation(repo.deleteArticleOptimistic(5));
  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://a.example/short", title: "New" }),
  );
  await Bun.sleep(20);
  expect(calls).toEqual(["DELETE"]);
  finishDelete();
  await runOperation(removal.done);
  await runOperation(save.done);
  expect(calls).toEqual(["DELETE", "POST"]);
});

test("a background retry reports a save the server rejects for good", async () => {
  let offline = true;
  respond((method) => {
    if (offline) throw new TypeError("offline");
    return method === "POST" ? json({ result: false }, 400) : json(backends.raindrop.empty);
  });
  const repo = open("raindrop");
  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://a.example/new", title: "New" }),
  );
  await runOperation(save.done);
  offline = false;
  const failures: Error[] = [];
  await runOperation(
    repo.flushPendingSaves({ force: true, onNeedsAttention: (error) => failures.push(error) }),
  );
  expect(failures).toHaveLength(1);
});

test("the next sync starts at the server's clock, not a fast client clock", async () => {
  const keys = getAccountStorageKeys({
    ...DEFAULT_SETTINGS,
    backend: "raindrop",
    apiConfig: backends.raindrop.apiConfig,
  });
  respond(
    () =>
      new Response(JSON.stringify(backends.raindrop.empty), {
        headers: { Date: "Thu, 01 Jan 2026 10:00:00 GMT" },
      }),
  );
  await runOperation(open("raindrop").syncWithAPI());
  expect(local[keys.lastSyncTimestamp]).toBe("2026-01-01T10:00:00.000Z");
});

test("a list that keeps failing is not downloaded again at every retry", async () => {
  let gets = 0;
  respond((method) => {
    if (method === "GET") gets++;
    return json(backends.raindrop.serverError, 500);
  });
  const repo = open("raindrop");
  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://a.example/new", title: "New" }),
  );
  await runOperation(save.done);
  await runOperation(repo.flushPendingSaves({ force: true }));
  const afterFirst = gets;
  expect(afterFirst).toBeGreaterThan(0);
  expect((await runOperation(repo.flushPendingSaves())).needsRetryAlarm).toBe(true);
  expect(gets).toBe(afterFirst);
  const queue = Object.keys(local).find((key) => key.startsWith("pendingSaves:")) ?? "";
  const [{ nextRetryAt }] = local[queue] as { nextRetryAt: number }[];
  expect(nextRetryAt).toBeGreaterThan(Date.now() + 10 * 60_000);
});

test("a save is not repeated when a rejected delete left the page on the server", async () => {
  const calls: string[] = [];
  let finishDelete!: () => void;
  const deleting = new Promise<void>((resolve) => (finishDelete = resolve));
  const item = { _id: 5, title: "Old", link: "https://a.example/old", created: "2026-01-01" };
  globalThis.fetch = Object.assign(
    async (_url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push(method);
      if (method !== "DELETE") return json({ result: true, items: [item], count: 1 });
      await deleting;
      return json({ result: false }, 400);
    },
    { preconnect: () => {} },
  );
  const repo = open("raindrop");
  const removal = await runOperation(repo.deleteArticleOptimistic(5));
  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://a.example/old", title: "Old" }),
  );
  finishDelete();
  await runOperation(removal.done);
  await runOperation(save.done);
  expect(calls).not.toContain("POST");
  expect(await runOperation(repo.getPendingSaveStatuses)).toEqual({});
  expect((await runOperation(repo.getAllArticles)).map((article) => article.id)).toEqual([5]);
});

test("removing a page while its finished save is being stored deletes it on the server", async () => {
  const calls: string[] = [];
  respond((method) => {
    calls.push(method);
    return json({
      result: true,
      item: { _id: 6, title: "New", link: "https://a.example/new", created: "2026-01-01" },
    });
  });
  const repo = open("raindrop");
  const originalSet = browser.storage.local.set;
  let writes = 0;
  let storing!: () => void;
  const stored = new Promise<void>((resolve) => (storing = resolve));
  browser.storage.local.set = async (values) => {
    if (++writes === 2) {
      storing();
      await Bun.sleep(30);
    }
    return originalSet(values);
  };
  try {
    const save = await runOperation(
      repo.saveArticleOptimistic({ url: "https://a.example/new", title: "New" }),
    );
    await stored;
    await runOperation(repo.deleteArticleOptimistic(save.article.id));
    await runOperation(save.done);
    await runOperation(repo.waitForPendingMutations);
  } finally {
    browser.storage.local.set = originalSet;
  }
  expect(calls.filter((method) => method !== "GET")).toEqual(["POST", "DELETE"]);
  expect((await runOperation(repo.getAllArticles)).map((article) => article.id)).toEqual([5]);
});

test("Instapaper looks for a moved save from the server's time, not a fast client's", async () => {
  const since: number[] = [];
  let saving = true;
  globalThis.fetch = Object.assign(
    async (input: unknown, init?: RequestInit) => {
      if (init?.method === "POST" && saving) throw new TypeError("offline");
      const url = String(input);
      const param = url.startsWith("http") ? new URL(url).searchParams.get("since") : null;
      if (param) since.push(Number(param));
      return new Response(JSON.stringify(backends.instapaper.empty), {
        headers: { Date: new Date(Date.now() - 900_000).toUTCString() },
      });
    },
    { preconnect: () => {} },
  );
  const repo = open("instapaper");
  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://a.example/new", title: "New" }),
  );
  await runOperation(save.done);
  saving = false;
  await runOperation(repo.flushPendingSaves({ force: true }));
  expect(since).toHaveLength(1);
  expect(since[0] * 1000).toBeLessThan(Date.now() - 900_000);
});

test("switching accounts while a removed save is being stored deletes nothing from the new account", async () => {
  const deletes: string[] = [];
  respond((method) => {
    if (method === "DELETE") deletes.push(method);
    return json({
      result: true,
      item: { _id: 6, title: "New", link: "https://a.example/new", created: "2026-01-01" },
    });
  });
  const repo = open("raindrop");
  const originalSet = browser.storage.local.set;
  let writes = 0;
  let storing!: () => void;
  const stored = new Promise<void>((resolve) => (storing = resolve));
  browser.storage.local.set = async (values) => {
    if (++writes === 2) {
      storing();
      await Bun.sleep(30);
    }
    return originalSet(values);
  };
  try {
    const save = await runOperation(
      repo.saveArticleOptimistic({ url: "https://a.example/new", title: "New" }),
    );
    await stored;
    const removal = runOperation(repo.deleteArticleOptimistic(save.article.id));
    await Bun.sleep(5);
    repo.initialize({
      ...DEFAULT_SETTINGS,
      backend: "instapaper",
      apiConfig: backends.instapaper.apiConfig,
    } as Settings);
    await removal;
    await runOperation(save.done);
    await runOperation(repo.waitForPendingMutations);
  } finally {
    browser.storage.local.set = originalSet;
  }
  expect(deletes).toEqual([]);
});

test("a save that the account did not keep reports a failure", async () => {
  const repo = open("raindrop");
  respond(() => json(backends.raindrop.empty));
  const originalGet = browser.storage.local.get;
  browser.storage.local.get = (async (keys: string[]) => {
    repo.retire();
    return originalGet(keys);
  }) as typeof originalGet;
  try {
    await expect(
      runOperation(repo.saveArticleOptimistic({ url: "https://a.example/new", title: "New" })),
    ).rejects.toMatchObject({ _tag: "ConfigurationFailure" });
  } finally {
    browser.storage.local.get = originalGet;
  }
  expect(Object.keys(local).some((key) => key.startsWith("pendingSaves:"))).toBe(false);
});
