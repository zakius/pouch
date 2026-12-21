import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { createLinkaceAdapter } from "../src/background/api/adapters/linkace-adapter";
import { runOperation } from "../src/background/api/effect-adapter";
import { errorResponse } from "../src/background/runtime-message";
import { TokenManager } from "../src/background/token-manager";
import { ArticlesRepository, getAccountStorageKeys } from "../src/background/articles-repository";
import { DEFAULT_SETTINGS } from "../src/utils/settings";
import { initializeUrlCanonizer } from "../src/utils/url-helpers";
import { resetFilterListSources, setFilterListSources } from "../src/utils/filter-list-manager";
import type { LinkaceSettings } from "../src/utils/settings-schemas";
import { storedArticles } from "./helpers/stored-articles";

const settings: LinkaceSettings = {
  ...DEFAULT_SETTINGS,
  backend: "linkace",
  apiConfig: { url: "https://links.example.com/sub/", token: "TOKEN" },
};
const base = "https://links.example.com/sub/api/v2/links";
const json = (body: unknown, status = 200, headers?: HeadersInit) =>
  new Response(JSON.stringify(body), { status, headers });
const link = (id: number) => ({
  id,
  title: `Link ${id}`,
  url: `https://example.com/${id}`,
  created_at: `2026-01-0${(id % 9) + 1} 00:00:00`,
});
const range = (from: number, to: number) =>
  Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
const urlOf = (call: [unknown, RequestInit?]) => new URL(String(call[0]));

const originalBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");
let storage: Record<string, unknown>;
let rejectReads: boolean;
function deferred<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  storage = {};
  rejectReads = false;
  Object.assign(globalThis, {
    browser: {
      permissions: { contains: async () => true },
      storage: {
        local: {
          get: async (keys: string | string[]) => {
            if (rejectReads) throw new Error("SECRET private://payload");
            return Object.fromEntries(
              (Array.isArray(keys) ? keys : [keys]).map((key) => [key, storage[key]]),
            );
          },
          set: async (data: Record<string, unknown>) => {
            Object.assign(storage, data);
          },
        },
      },
      alarms: { get: async () => ({ periodInMinutes: 5 }), create: async () => {} },
      idle: { queryState: async () => "active" },
    },
  });
});
afterEach(() => {
  mock.restore();
  resetFilterListSources();
  if (originalBrowser) Object.defineProperty(globalThis, "browser", originalBrowser);
  else Reflect.deleteProperty(globalThis, "browser");
});

const api = (handler: (url: URL, init?: RequestInit) => Response | Promise<Response>) =>
  spyOn(globalThis, "fetch").mockImplementation(async (url, init) =>
    handler(new URL(String(url)), init),
  );
const acquire = (config = settings) => runOperation(createLinkaceAdapter(config));
const failure = async (operation: Effect.Effect<unknown, unknown>, signal?: AbortSignal) => {
  try {
    await runOperation(operation, signal);
    throw new Error("Expected failure");
  } catch (error) {
    return errorResponse(error);
  }
};
const operations = ["save", "delete", "sync", "testConnection"] as const;
const run = async (operation: (typeof operations)[number]) => {
  const adapter = await acquire();
  return operation === "save"
    ? adapter.saveArticle({ url: "https://example.com/1", title: "Link 1" })
    : operation === "delete"
      ? adapter.deleteArticle(1)
      : operation === "sync"
        ? adapter.sync()
        : adapter.testConnection;
};

for (const [variant, body] of [
  ["wrapped", { data: link(1) }],
  ["bare", link(1)],
] as const) {
  test(`save posts JSON with the static token and maps a ${variant} created link`, async () => {
    const fetchMock = api(() => json(body));
    const saved = await runOperation(await run("save"));
    expect(saved).toEqual({
      id: 1,
      title: "Link 1",
      url: "https://example.com/1",
      created_at: link(1).created_at,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe(base);
    expect(init?.method).toBe("POST");
    const headers = new Headers(init?.headers);
    expect(headers.get("Authorization")).toBe("Bearer TOKEN");
    expect(headers.get("Accept")).toBe("application/json");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(String(init?.body))).toEqual({
      url: "https://example.com/1",
      title: "Link 1",
    });
  });
}

test("save omits blank title and never sends visibility or check_disabled", async () => {
  for (const title of ["", "   "]) {
    const fetchMock = api(() => json({ data: link(1) }));
    const adapter = await acquire();
    await runOperation(adapter.saveArticle({ url: "https://example.com/1", title }));
    const body = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as Record<string, unknown>;
    expect(body).toEqual({ url: "https://example.com/1" });
    expect("title" in body).toBe(false);
    expect("visibility" in body).toBe(false);
    expect("check_disabled" in body).toBe(false);
    mock.restore();
  }
});

test("delete and connection test use their endpoints with the static token", async () => {
  // LinkAce answers a successful delete with an empty array.
  const fetchMock = api((_url, init) => json(init?.method === "DELETE" ? [] : { data: [] }));
  const adapter = await acquire();
  await runOperation(adapter.deleteArticle(7));
  expect(await runOperation(adapter.testConnection)).toBe(true);
  const [remove, probe] = fetchMock.mock.calls;
  expect(String(remove[0])).toBe(`${base}/7`);
  expect(remove[1]?.method).toBe("DELETE");
  expect(new Headers(remove[1]?.headers).get("Content-Type")).toBe("application/json");
  expect(String(probe[0])).toBe(`${base}?per_page=1`);
  expect(new Headers(probe[1]?.headers).has("Content-Type")).toBe(false);
  for (const [, init] of fetchMock.mock.calls)
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer TOKEN");
});

test("missing, header-unsafe, or invalid settings fail acquisition before any request", async () => {
  const fetchMock = spyOn(globalThis, "fetch");
  for (const apiConfig of [
    { url: settings.apiConfig.url, token: "" },
    { url: settings.apiConfig.url, token: "  " },
    { url: settings.apiConfig.url, token: "a\r\nX-Injected: 1" },
    { url: "not a url", token: "TOKEN" },
  ])
    expect((await failure(createLinkaceAdapter({ ...settings, apiConfig }))).code).toBe(
      "ConfigurationFailure",
    );
  expect(fetchMock).not.toHaveBeenCalled();
});

test("the static token never enters TokenManager or refresh, and rejection is never retried unauthenticated", async () => {
  const tokens = new TokenManager({ persist: false });
  const legacy = {
    accessToken: "LEGACY",
    refreshToken: "",
    tokenType: "Bearer",
    expiresAt: Date.now() - 1000,
    issuedAt: 0,
    refreshCount: 0,
  };
  await runOperation(tokens.storeToken("linkace", legacy));
  const refresh = spyOn(tokens, "refreshToken");
  const getAccessToken = spyOn(tokens, "getAccessToken");
  const fetchMock = api((url) =>
    url.searchParams.get("per_page") === "1"
      ? json({ message: "Unauthenticated." }, 401)
      : json({ data: [link(1)] }),
  );
  const repo = new ArticlesRepository(tokens);
  await repo.initialize(settings);
  await runOperation(repo.syncWithAPI());
  const rejected = await runOperation(repo.testConnection).catch((error: unknown) =>
    errorResponse(error),
  );
  expect(rejected).toMatchObject({
    code: "CredentialsFailure",
    details: { operation: "linkace.testConnection" },
  });
  await runOperation(tokens.checkAndRefreshTokens);
  expect(refresh).not.toHaveBeenCalled();
  expect(getAccessToken).not.toHaveBeenCalled();
  const linkace = fetchMock.mock.calls.filter(([url]) => urlOf([url]).host === "links.example.com");
  expect(linkace).toHaveLength(2);
  expect(tokens.getTokenMetadata("linkace")).toMatchObject({ accessToken: "LEGACY" });
  for (const [, init] of linkace)
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer TOKEN");
});

for (const [name, response] of [
  [
    "a validation rejection",
    () => json({ message: "SECRET", errors: { title: ["SECRET is invalid"] } }, 422),
  ],
  ["a success-status message envelope", () => json({ message: "SECRET" })],
] as const) {
  for (const operation of operations) {
    test(`${operation} maps ${name} to a safe provider rejection without claiming an outcome`, async () => {
      const fetchMock = api(() => response());
      const result = await failure(await run(operation));
      expect(result.code).toBe("ProviderFailure");
      expect(result.details).toEqual({ operation: `linkace.${operation}` });
      expect(JSON.stringify(result)).not.toContain("SECRET");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }
}

for (const operation of operations) {
  test(`${operation} keeps HTTP, schema, and network failures distinct from provider rejection`, async () => {
    for (const [response, code] of [
      [() => new Response("<html>SECRET</html>", { status: 404 }), "HttpFailure"],
      [() => new Response("<html>SECRET login</html>"), "InvalidResponseFailure"],
      [
        () => {
          throw new TypeError("SECRET request payload");
        },
        "NetworkFailure",
      ],
    ] as const) {
      api(response);
      const result = await failure(await run(operation));
      expect(result.code).toBe(code);
      expect(JSON.stringify(result)).not.toContain("SECRET");
      mock.restore();
    }
  });
}

for (const operation of operations) {
  test(`${operation} reports a timeout distinctly and aborts the request`, async () => {
    const seen = deferred<void>();
    let signal: AbortSignal | undefined;
    spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      signal = init?.signal ?? undefined;
      seen.resolve();
      return new Promise<Response>(() => {});
    });
    const pending = await run(operation);
    const timeoutMs = operation === "testConnection" ? 10000 : 30000;
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(Effect.flip(pending));
        yield* Effect.promise(() => seen.promise);
        yield* TestClock.adjust(timeoutMs);
        return yield* Fiber.join(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(errorResponse(error)).toMatchObject({
      code: "TimeoutFailure",
      details: {
        operation: `linkace.${operation}`,
        timeoutMs,
        ...(operation === "save" || operation === "delete"
          ? { remoteOperation: operation, remoteOutcome: "unknown" }
          : {}),
      },
    });
    expect(signal?.aborted).toBe(true);
  });
}

for (const kind of ["network", "server", "provider-server"] as const) {
  for (const operation of ["save", "delete"] as const) {
    test(`${operation} with unknown ${kind} outcome is never repeated`, async () => {
      const fetchMock = api(() => {
        if (kind === "network") throw new TypeError("SECRET request payload");
        return kind === "server" ? json({}, 503) : json({ message: "SECRET Server Error" }, 500);
      });
      const result = await failure(await run(operation));
      expect(result.code).toBe(
        kind === "network"
          ? "NetworkFailure"
          : kind === "server"
            ? "HttpFailure"
            : "ProviderFailure",
      );
      expect(result.details).toMatchObject({
        remoteOperation: operation,
        remoteOutcome: "unknown",
      });
      expect(result.error).toContain("Do not repeat it");
      expect(JSON.stringify(result)).not.toContain("SECRET");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }
}

test("save without a created link is an invalid response with unknown outcome", async () => {
  const fetchMock = api(() => json({ data: { id: "SECRET" } }));
  const result = await failure(await run("save"));
  expect(result).toMatchObject({
    code: "InvalidResponseFailure",
    details: { responseKind: "response", remoteOperation: "save", remoteOutcome: "unknown" },
  });
  expect(JSON.stringify(result)).not.toContain("SECRET");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

for (const body of [
  { data: "SECRET" },
  { links: [] },
  { data: [{ id: 1, title: "SECRET" }] },
  { data: [], meta: { last_page: "SECRET" } },
]) {
  test(`malformed sync page ${JSON.stringify(body)} is an invalid response`, async () => {
    api(() => json(body));
    const result = await failure(await run("sync"));
    expect(result).toMatchObject({
      code: "InvalidResponseFailure",
      details: { operation: "linkace.sync" },
    });
    expect(JSON.stringify(result)).not.toContain("SECRET");
  });
}

test("rate-limited requests retry three times, then report the exhausted budget", async () => {
  const fetchMock = api(() => json({}, 429, { "Retry-After": "0" }));
  const result = await failure(await run("sync"));
  expect(result).toMatchObject({
    code: "RateLimitFailure",
    details: { operation: "linkace.sync" },
  });
  expect(fetchMock).toHaveBeenCalledTimes(4);
});

test("a rate-limited save was not processed, so it retries and succeeds once", async () => {
  let calls = 0;
  const fetchMock = api(() =>
    ++calls === 1 ? json({}, 429, { "Retry-After": "0" }) : json({ data: link(1) }),
  );
  expect((await runOperation(await run("save"))).id).toBe(1);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

for (const [name, total, pageBody] of [
  [
    "meta.last_page",
    405,
    (ids: number[], page: number) => ({
      data: ids.map(link),
      meta: { current_page: page, last_page: 3 },
    }),
  ],
  [
    "flat last_page",
    405,
    (ids: number[], page: number) => ({ data: ids.map(link), current_page: page, last_page: 3 }),
  ],
  ["no metadata and a short last page", 405, (ids: number[]) => ({ data: ids.map(link) })],
] as const) {
  test(`multi-page sync follows ${name} and preserves order and totals`, async () => {
    const fetchMock = api((url) => {
      const page = Number(url.searchParams.get("page"));
      return json(pageBody(range((page - 1) * 200 + 1, Math.min(page * 200, total)), page));
    });
    const result = await runOperation((await acquire()).sync({ mode: "overwrite" }));
    expect(result.articles.map((a) => a.id)).toEqual(range(1, total));
    expect(result.mode).toBe("overwrite");
    expect(result.metadata).toMatchObject({
      totalFetched: total,
      totalProcessed: total,
      apiVersion: "2.0",
    });
    const urls = fetchMock.mock.calls.map(urlOf);
    expect(urls.map((url) => url.searchParams.get("page"))).toEqual(["1", "2", "3"]);
    for (const url of urls) {
      expect(url.pathname).toBe("/sub/api/v2/links");
      expect(url.searchParams.get("per_page")).toBe("200");
      expect(url.searchParams.get("order_by")).toBe("id");
      expect(url.searchParams.get("order_dir")).toBe("asc");
      expect(url.searchParams.has("created_after")).toBe(false);
    }
  });
}

test("without metadata a full last page needs one empty page to end the listing", async () => {
  const fetchMock = api((url) =>
    json({ data: url.searchParams.get("page") === "1" ? range(1, 200).map(link) : [] }),
  );
  const result = await runOperation((await acquire()).sync());
  expect(result.articles).toHaveLength(200);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("a page total overrides a full page", async () => {
  const fetchMock = api(() => json({ data: range(1, 200).map(link), meta: { last_page: 1 } }));
  await runOperation((await acquire()).sync());
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("a server that ignores the page parameter fails as an incomplete snapshot instead of looping", async () => {
  const fetchMock = api(() => json({ data: range(1, 200).map(link) }));
  const result = await failure(await run("sync"));
  expect(result).toMatchObject({
    code: "IncompleteSnapshotFailure",
    details: { operation: "linkace.sync" },
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

for (const [name, secondPage] of [
  ["meta.current_page", { data: [link(2)], meta: { current_page: 1, last_page: 2 } }],
  ["flat current_page", { data: [link(2)], current_page: 1, last_page: 2 }],
] as const) {
  test(`mismatched ${name} fails as an incomplete snapshot`, async () => {
    const fetchMock = api((url) =>
      json(
        url.searchParams.get("page") === "1"
          ? { data: [link(1)], meta: { current_page: 1, last_page: 2 } }
          : secondPage,
      ),
    );
    const result = await failure(await run("sync"));
    expect(result).toMatchObject({
      code: "IncompleteSnapshotFailure",
      details: { operation: "linkace.sync" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
}

test("sync deduplicates duplicate link IDs across and within pages", async () => {
  const fetchMock = api((url) => {
    const page = url.searchParams.get("page");
    return json(
      page === "1"
        ? { data: [link(1), link(2), link(2)], meta: { current_page: 1, last_page: 2 } }
        : { data: [link(2), link(3)], meta: { current_page: 2, last_page: 2 } },
    );
  });
  const result = await runOperation((await acquire()).sync());
  expect(result.articles.map((a) => a.id)).toEqual([1, 2, 3]);
  expect(result.metadata).toMatchObject({ totalFetched: 3, totalProcessed: 3 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

test("sync never sends created_after and always returns overwrite mode even when update is requested", async () => {
  const fetchMock = api(() => json({ data: [link(3)] }));
  const adapter = await acquire();
  const lastSyncTimestamp = "2023-11-14T22:13:20.999Z";
  const update = await runOperation(adapter.sync({ mode: "update", lastSyncTimestamp }));
  const full = await runOperation(adapter.sync({ mode: "overwrite", lastSyncTimestamp }));
  expect(update.mode).toBe("overwrite");
  expect(full.mode).toBe("overwrite");
  for (const url of fetchMock.mock.calls.map(urlOf)) {
    expect(url.searchParams.get("per_page")).toBe("200");
    expect(url.searchParams.get("order_by")).toBe("id");
    expect(url.searchParams.get("order_dir")).toBe("asc");
    expect(url.searchParams.has("created_after")).toBe(false);
  }
});

for (const [inputUrl, expectedBase] of [
  ["https://links.example.com", "https://links.example.com"],
  ["https://links.example.com/", "https://links.example.com"],
  ["https://links.example.com/api/v2", "https://links.example.com"],
  ["https://links.example.com/api/v2/", "https://links.example.com"],
  ["  https://links.example.com/API/V2///  ", "https://links.example.com"],
  ["https://links.example.com/linkace", "https://links.example.com/linkace"],
  ["https://links.example.com/linkace/", "https://links.example.com/linkace"],
  ["https://links.example.com/linkace/api/v2", "https://links.example.com/linkace"],
  ["https://links.example.com/linkace/api/v2/", "https://links.example.com/linkace"],
] as const) {
  test(`normalizes base URL ${JSON.stringify(inputUrl)} -> ${expectedBase}`, async () => {
    const fetchMock = api(() => json({ data: [] }));
    const adapter = await acquire({
      ...settings,
      apiConfig: { url: inputUrl, token: "TOKEN" },
    });
    expect(await runOperation(adapter.testConnection)).toBe(true);
    expect(String(fetchMock.mock.calls[0][0])).toBe(`${expectedBase}/api/v2/links?per_page=1`);
  });
}

test("cancellation during the page wait stops pagination without another request", async () => {
  const seen = deferred<void>();
  const fetchMock = api(() => {
    seen.resolve();
    return json({ data: range(1, 200).map(link), meta: { last_page: 2 } });
  });
  const adapter = await acquire();
  const controller = new AbortController();
  const result = failure(adapter.sync(), controller.signal);
  await seen.promise;
  await new Promise((resolve) => setTimeout(resolve, 10));
  controller.abort();
  expect((await result).code).toBe("OPERATION_INTERRUPTED");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("cancellation aborts an in-flight delete and reports an unknown outcome", async () => {
  const seen = deferred<void>();
  let signal: AbortSignal | undefined;
  spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    signal = init?.signal ?? undefined;
    seen.resolve();
    return new Promise<Response>(() => {});
  });
  const controller = new AbortController();
  const result = failure(await run("delete"), controller.signal);
  await seen.promise;
  controller.abort();
  expect(await result).toMatchObject({
    code: "OPERATION_INTERRUPTED",
    details: { remoteOperation: "delete", remoteOutcome: "unknown" },
  });
  expect(signal?.aborted).toBe(true);
});

test("draft connection test reports an actionable failure and stores no credentials", async () => {
  api(() => json({ message: "Unauthenticated." }, 401));
  const repo = new ArticlesRepository(new TokenManager());
  await repo.initialize(settings);
  const result = await runOperation(repo.testConnection).catch((error: unknown) =>
    errorResponse(error),
  );
  expect(result).toMatchObject({
    code: "CredentialsFailure",
    details: { operation: "linkace.testConnection" },
  });
  expect(storage.api_tokens).toBeUndefined();
});

test("repository save, delete, overwrite and update sync commit LinkAce outcomes", async () => {
  setFilterListSources([{ name: "empty", url: "data:text/plain,! empty" }]);
  await initializeUrlCanonizer();
  const keys = getAccountStorageKeys(settings);
  let listed = [1, 2];
  api((_url, init) => {
    if (init?.method === "POST") return json({ data: link(3) });
    if (init?.method === "DELETE") return json([]);
    return json({ data: listed.map(link) });
  });
  const ids = () =>
    storedArticles(storage, keys)
      .map((a) => a.id)
      .sort();
  const repo = new ArticlesRepository(new TokenManager({ persist: false }));
  await repo.initialize(settings);
  await runOperation(repo.syncWithAPI({ mode: "overwrite" }));
  expect(ids()).toEqual([1, 2]);
  await runOperation(repo.saveArticle({ url: "https://example.com/3", title: "Link 3" }));
  expect(ids()).toEqual([1, 2, 3]);
  await runOperation(repo.deleteArticle(1));
  expect(ids()).toEqual([2, 3]);
  listed = [4];
  await runOperation(repo.syncWithAPI({ mode: "update" }));
  expect(ids()).toEqual([4]);
  listed = [4, 5];
  await runOperation(repo.syncWithAPI({ mode: "overwrite" }));
  expect(ids()).toEqual([4, 5]);
  expect(typeof storage[keys.lastSyncTimestamp]).toBe("string");
});

for (const operation of ["save", "delete"] as const) {
  test(`confirmed ${operation} survives post-mutation local-read failure with safe runtime advice`, async () => {
    setFilterListSources([{ name: "empty", url: "data:text/plain,! empty" }]);
    await initializeUrlCanonizer();
    const fetchMock = api((_url, init) =>
      json(init?.method === "POST" ? { data: link(1) } : { data: [] }),
    );
    const repo = new ArticlesRepository(new TokenManager({ persist: false }));
    await repo.initialize(settings);
    await runOperation(repo.testConnection);
    rejectReads = true;
    const result = await failure(
      operation === "save"
        ? repo.saveArticle({ url: "https://example.com/1", title: "a" })
        : repo.deleteArticle(1),
    );
    expect(result.code).toBe("BrowserFailure");
    expect(result.details).toMatchObject({
      remoteOperation: operation,
      remoteOutcome: "succeeded",
    });
    expect(result.error).toContain("Do not repeat it");
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method !== undefined)).toHaveLength(1);
  });
}

for (const [trashVariant, trashBody, restoreVariant, restoreResponse] of [
  ["paginated trash", { data: [link(2), link(1)] }, "empty array", () => json([])],
  ["bare-array trash", [link(2), link(1)], "message envelope", () => json({ message: "Restored" })],
  [
    "paginated trash",
    { data: [link(1)] },
    "204 no content",
    () => new Response(null, { status: 204 }),
  ],
  [
    "paginated trash",
    { data: [link(1)] },
    "restored link payload",
    () => json({ data: { ...link(1), title: "Restored Link 1" } }),
  ],
] as const) {
  test(`save restores a trashed link on 422 URL conflict (${trashVariant}, ${restoreVariant})`, async () => {
    const fetchMock = api((url, init) => {
      if (url.pathname === "/sub/api/v2/links" && init?.method === "POST") {
        return json(
          {
            message: "The url has already been taken.",
            errors: { url: ["The url has already been taken."] },
          },
          422,
        );
      }
      if (url.pathname === "/sub/api/v2/trash/links") return json(trashBody);
      if (url.pathname === "/sub/api/v2/trash/restore" && init?.method === "PATCH")
        return restoreResponse();
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
    });
    const saved = await runOperation(await run("save"));
    expect(saved).toEqual({
      id: 1,
      title: restoreVariant === "restored link payload" ? "Restored Link 1" : "Link 1",
      url: "https://example.com/1",
      created_at: link(1).created_at,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [, trashCall, restoreCall] = fetchMock.mock.calls;
    expect(new Headers(trashCall[1]?.headers).has("Content-Type")).toBe(false);
    expect(urlOf(restoreCall).pathname).toBe("/sub/api/v2/trash/restore");
    expect(restoreCall[1]?.method).toBe("PATCH");
    const restoreHeaders = new Headers(restoreCall[1]?.headers);
    expect(restoreHeaders.get("Content-Type")).toBe("application/json");
    expect(restoreHeaders.get("Accept")).toBe("application/json");
    expect(restoreHeaders.get("Authorization")).toBe("Bearer TOKEN");
    expect(JSON.parse(String(restoreCall[1]?.body))).toEqual({ model: "link", id: 1 });
  });
}

test("save paginates through trash on 422 URL conflict to find and restore a trashed link", async () => {
  const fetchMock = api((url, init) => {
    if (url.pathname === "/sub/api/v2/links" && init?.method === "POST") {
      return json({ message: "Duplicate", errors: { url: ["Duplicate"] } }, 422);
    }
    if (url.pathname === "/sub/api/v2/trash/links") {
      const page = Number(url.searchParams.get("page"));
      return json({
        data: page === 1 ? [link(2), link(3)] : [link(1)],
        last_page: 2,
      });
    }
    if (url.pathname === "/sub/api/v2/trash/restore" && init?.method === "PATCH") return json([]);
    throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
  });
  const saved = await runOperation(await run("save"));
  expect(saved.id).toBe(1);
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(
    fetchMock.mock.calls.slice(1, 3).map((call) => urlOf(call).searchParams.get("page")),
  ).toEqual(["1", "2"]);
});

for (const [scenario, trashResponse] of [
  ["URL is not in trash", () => json({ data: [link(2)] })],
  ["trash is empty", () => json({ data: [] })],
  ["trash endpoint returns 404", () => json({ message: "SECRET not found" }, 404)],
  ["trash endpoint returns 500", () => json({ message: "SECRET server error" }, 500)],
] as const) {
  test(`save fails cleanly with ProviderFailure when 422 URL conflict ${scenario}`, async () => {
    const fetchMock = api((url, init) => {
      if (url.pathname === "/sub/api/v2/links" && init?.method === "POST") {
        return json({ message: "SECRET", errors: { url: ["SECRET is taken"] } }, 422);
      }
      if (url.pathname === "/sub/api/v2/trash/links") return trashResponse();
      if (url.pathname === "/sub/api/v2/search/links") return json({ data: [link(2)] });
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
    });
    const result = await failure(await run("save"));
    expect(result.code).toBe("ProviderFailure");
    expect(result.details).toEqual({ operation: "linkace.save" });
    expect(JSON.stringify(result)).not.toContain("SECRET");
    // Another user's match proves nothing while the trash may hold the user's own copy.
    expect(fetchMock).toHaveBeenCalledTimes(scenario.includes("returns") ? 2 : 3);
  });
}

for (const kind of ["network", "server"] as const) {
  test(`save marks unknown outcome when trash restore fails with ${kind} error`, async () => {
    const fetchMock = api((url, init) => {
      if (url.pathname === "/sub/api/v2/links" && init?.method === "POST") {
        return json({ message: "Duplicate", errors: { url: ["Duplicate"] } }, 422);
      }
      if (url.pathname === "/sub/api/v2/trash/links") return json({ data: [link(1)] });
      if (url.pathname === "/sub/api/v2/trash/restore" && init?.method === "PATCH") {
        if (kind === "network") throw new TypeError("SECRET network");
        return json({ message: "SECRET server error" }, 500);
      }
      throw new Error(`Unexpected request: ${init?.method ?? "GET"} ${url.pathname}`);
    });
    const result = await failure(await run("save"));
    expect(result.code).toBe(kind === "network" ? "NetworkFailure" : "ProviderFailure");
    expect(result.details).toMatchObject({
      operation: "linkace.save",
      remoteOperation: "save",
      remoteOutcome: "unknown",
    });
    expect(result.error).toContain("Do not repeat it");
    expect(JSON.stringify(result)).not.toContain("SECRET");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
}

test("repository save commits restored trashed link and tracks mutation success", async () => {
  setFilterListSources([{ name: "empty", url: "data:text/plain,! empty" }]);
  await initializeUrlCanonizer();
  const keys = getAccountStorageKeys(settings);
  api((url, init) => {
    if (url.pathname === "/sub/api/v2/links" && init?.method === "POST") {
      return json({ message: "Duplicate", errors: { url: ["Duplicate"] } }, 422);
    }
    if (url.pathname === "/sub/api/v2/trash/links") return json({ data: [link(1)] });
    if (url.pathname === "/sub/api/v2/trash/restore" && init?.method === "PATCH") return json([]);
    return json({ data: [] });
  });
  const repo = new ArticlesRepository(new TokenManager({ persist: false }));
  await repo.initialize(settings);
  await runOperation(repo.syncWithAPI({ mode: "overwrite" }));
  const saved = await runOperation(
    repo.saveArticle({ url: "https://example.com/1", title: "Link 1" }),
  );
  expect(saved.id).toBe(1);
  expect(storedArticles(storage, keys).map((a) => a.id)).toEqual([1]);
});

test("sync rejects missing rows even when the last page is nonempty", async () => {
  api(() => json({ data: [link(1)], meta: { total: 2, last_page: 1 } }));
  expect(await failure(await run("sync"))).toMatchObject({ code: "IncompleteSnapshotFailure" });
});

test("only owner-verified LinkAce links confirm queued saves", async () => {
  api(() =>
    json({
      data: [
        { ...link(1), user_id: 2, visibility: 1 },
        { ...link(2), user_id: 1, visibility: 2 },
        { ...link(3), user_id: 1, visibility: 3 },
        link(4),
      ],
    }),
  );
  const result = await runOperation((await acquire()).sync());
  expect(result.articles.map((a) => !!a.excludeFromReconciliation)).toEqual([
    true,
    false,
    false,
    true,
  ]);
});

const publicLink = (id: number, user_id = 7) => ({ ...link(id), user_id, visibility: 1 });
const excluded = (articles: { excludeFromReconciliation?: boolean }[]) =>
  articles.map((article) => article.excludeFromReconciliation === true);

test("the trash names the token's user when every own link is public, and a restart remembers it", async () => {
  let trash = [publicLink(9)];
  const fetchMock = api((url) =>
    url.pathname.endsWith("/trash/links")
      ? json(trash)
      : json({ data: [publicLink(1), publicLink(2, 8)] }),
  );
  expect(excluded((await runOperation((await acquire()).sync())).articles)).toEqual([false, true]);

  trash = [];
  fetchMock.mockClear();
  expect(excluded((await runOperation((await acquire()).sync())).articles)).toEqual([false, true]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("a failed ownership lookup leaves public links unverified without failing the sync", async () => {
  api((url) =>
    url.pathname.endsWith("/trash/links") ? json({}, 500) : json({ data: [publicLink(1)] }),
  );
  expect(excluded((await runOperation((await acquire()).sync())).articles)).toEqual([true]);
});

test("a rejected duplicate resolves to the user's existing link instead of a stuck save", async () => {
  api((url, init) => {
    if (init?.method === "POST")
      return json({ message: "Duplicate", errors: { url: ["Duplicate"] } }, 422);
    if (url.pathname.endsWith("/trash/links")) return json([]);
    return json({ data: [publicLink(1)] });
  });
  const repo = new ArticlesRepository(new TokenManager({ persist: false }));
  repo.initialize(settings);
  await runOperation(repo.syncWithAPI());
  expect(await runOperation(repo.findSaved("https://example.com/1"))).toBeUndefined();

  const save = await runOperation(
    repo.saveArticleOptimistic({ url: "https://example.com/1", title: "Link 1" }),
  );
  await runOperation(save.done);
  expect(await runOperation(repo.getPendingSaveStatuses)).toEqual({});
  expect((await runOperation(repo.getAllArticles)).map((a) => a.id)).toEqual([1]);
  await runOperation(repo.syncWithAPI());
  expect((await runOperation(repo.findSaved("https://example.com/1")))?.id).toBe(1);
});

test("a duplicate that several users share is not claimed", async () => {
  api((url, init) => {
    if (init?.method === "POST")
      return json({ message: "Duplicate", errors: { url: ["Duplicate"] } }, 422);
    if (url.pathname.endsWith("/trash/links")) return json([]);
    return json({ data: [publicLink(1), { ...publicLink(1, 8), id: 2 }] });
  });
  expect((await failure(await run("save"))).code).toBe("ProviderFailure");
});

test("restoring the last trashed link identifies the user for later syncs", async () => {
  let trash = [publicLink(1)];
  api((url, init) => {
    if (init?.method === "POST")
      return json({ message: "Duplicate", errors: { url: ["Duplicate"] } }, 422);
    if (init?.method === "PATCH") {
      trash = [];
      return json({});
    }
    return url.pathname.endsWith("/trash/links")
      ? json(trash)
      : json({ data: [publicLink(1), publicLink(2, 8)] });
  });
  await runOperation(
    (await acquire()).saveArticle({ url: "https://example.com/1", title: "Link 1" }),
  );
  expect(excluded((await runOperation((await acquire()).sync())).articles)).toEqual([false, true]);
});

test("a search with more pages does not prove that a match is the user's own", async () => {
  api((url, init) => {
    if (init?.method === "POST")
      return json({ message: "Duplicate", errors: { url: ["Duplicate"] } }, 422);
    if (url.pathname.endsWith("/trash/links")) return json([]);
    return json({ data: [publicLink(1, 8)], last_page: 2 });
  });
  expect((await failure(await run("save"))).code).toBe("ProviderFailure");
});
