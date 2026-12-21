import { logger } from "../../../utils/logger";
import { Cause, Effect, Exit, Fiber } from "effect";
import * as v from "valibot";
import { reportRemoteOutcome, storageShutdownSignal } from "../../../utils/fatal-storage";
import { wallabagConfigSchema, wallabagSettingsSchema } from "../../../utils/settings-schemas";
import type { TokenManager } from "../../token-manager";
import { parseOAuthToken, tokenManager } from "../../token-manager";
import {
  checkHostPermission,
  requestJson,
  validate,
  type EffectRequest,
} from "../effect-api-client";
import {
  ConfigurationFailure,
  CredentialsFailure,
  HttpFailure,
  IncompleteSnapshotFailure,
  recordMutationSuccess,
  storageHealthy,
  type EffectAdapter,
  type AcquisitionError,
  type TransportError,
} from "../effect-adapter";
import type { Article } from "../../../types/common";
import type { SavingArticle, SyncOptions } from "../read-it-later-adapter";
export { wallabagConfigSchema, wallabagSettingsSchema };
export type WallabagSettings = v.InferInput<typeof wallabagSettingsSchema>;
export type WallabagConfig = v.InferInput<typeof wallabagConfigSchema>;

const WALLABAG_SYNC_PER_PAGE = 150;
// A full sync requests the pages after the first this many at a time: 20 pages then wait for 6
// round trips instead of 20, without bursting a small self-hosted server.
const WALLABAG_SYNC_PAGE_CONCURRENCY = 4;
const WALLABAG_SINCE_OVERLAP_SECONDS = 120;
const wallabagItemSchema = v.object({
  id: v.union([
    v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    v.pipe(v.string(), v.regex(/^\d+$/)),
  ]),
  title: v.nullish(v.string()),
  url: v.nullish(v.string()),
  given_url: v.nullish(v.string()),
  created_at: v.string(),
});

const wallabagErrorSchema = v.object({
  error: v.string(),
  error_description: v.optional(v.string()),
  message: v.optional(v.string()),
});

const wallabagSyncResponseSchema = v.union([
  v.object({
    _embedded: v.object({
      items: v.array(wallabagItemSchema),
    }),
    _links: v.optional(
      v.object({
        first: v.optional(v.object({ href: v.string() })),
        last: v.optional(v.object({ href: v.string() })),
        self: v.optional(v.object({ href: v.string() })),
      }),
    ),
    limit: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    page: v.pipe(v.number(), v.safeInteger(), v.minValue(1)),
    pages: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
    total: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
  }),
  wallabagErrorSchema,
]);

/** Wallabag sends its server's UTC offset, but the list sorts dates as text. */
const toUtc = (date: string) => {
  const time = Date.parse(date.replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return date.endsWith("Z") || Number.isNaN(time) ? date : new Date(time).toISOString();
};

export const createWallabagAdapter = Effect.fn("wallabag.acquire")(function* (
  settings: WallabagSettings,
  tokens: TokenManager = tokenManager,
) {
  const parsed = v.safeParse(wallabagSettingsSchema, settings);
  if (
    !parsed.success ||
    !parsed.output.apiConfig.password ||
    !parsed.output.apiConfig.clientId ||
    !parsed.output.apiConfig.clientSecret ||
    !parsed.output.apiConfig.username
  )
    return yield* Effect.fail(new ConfigurationFailure("wallabag.acquire"));
  const config = { ...parsed.output.apiConfig };
  const baseUrl = config.url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api$/i, "");
  const tokenUrl = `${baseUrl}/oauth/v2/token`;
  const generation = yield* tokens.bindAccount("wallabag", JSON.stringify(config));
  const owned = Effect.try({
    try: () => tokens.assertAccount("wallabag", generation),
    catch: () => new CredentialsFailure("wallabag.account"),
  });
  yield* checkHostPermission(baseUrl, "wallabag.acquire");
  yield* owned;
  tokens.setRefreshConfigProvider("wallabag", () => ({
    serviceName: "wallabag",
    refreshUrl: tokenUrl,
    clientId: config.clientId,
    clientSecret: config.clientSecret,
    refreshToken: tokens.getTokenMetadata("wallabag")?.refreshToken ?? "",
  }));
  const runAuthenticate: Effect.Effect<void, TransportError> = Effect.gen(function* () {
    yield* owned;
    const data = yield* requestJson({
      operation: "wallabag.authenticate",
      url: tokenUrl,
      responseKind: "token",
      init: {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "password",
          client_id: config.clientId,
          client_secret: config.clientSecret,
          username: config.username,
          password: config.password || "",
        }),
      },
    });
    const token = yield* parseOAuthToken(data, "wallabag.authenticate");
    const now = Date.now();
    yield* tokens.storeToken(
      "wallabag",
      {
        accessToken: token.access_token,
        refreshToken: token.refresh_token ?? "",
        tokenType: token.token_type ?? "Bearer",
        expiresAt: now + (token.expires_in ?? 3600) * 1000,
        issuedAt: now,
        scope: token.scope ?? undefined,
        refreshCount: 0,
      },
      "succeeded",
      "authentication",
      generation,
    );
  });
  let authFiber: Fiber.Fiber<void, TransportError> | undefined;
  const authenticate: Effect.Effect<void, TransportError> = Effect.suspend(() => {
    if (authFiber) return Fiber.join(authFiber);
    return Effect.forkDetach(runAuthenticate).pipe(
      Effect.flatMap((fiber) => {
        if (authFiber) {
          fiber.interruptUnsafe();
          return Fiber.join(authFiber);
        }
        authFiber = fiber;
        const shutdown = storageShutdownSignal();
        const stop = () => fiber.interruptUnsafe();
        shutdown.addEventListener("abort", stop, { once: true });
        if (shutdown.aborted) stop();
        fiber.addObserver((exit) => {
          shutdown.removeEventListener("abort", stop);
          if (Exit.isFailure(exit) && Cause.hasDies(exit.cause))
            logger.error("Wallabag authentication died:", Cause.pretty(exit.cause));
          if (authFiber === fiber) authFiber = undefined;
        });
        return Fiber.join(fiber);
      }),
    );
  });
  const onAuthRejected = (authorization: string | undefined) =>
    Effect.gen(function* () {
      yield* owned;
      const token = tokens.getTokenMetadata("wallabag");
      if (token && !token.refreshToken && authorization === `Bearer ${token.accessToken}`)
        yield* tokens.discardRejectedToken("wallabag", token);
    });
  const hasRotatedToken = (rejectedAuthorization: string | undefined) => {
    const current = tokens.getTokenMetadata("wallabag");
    if (!current || Date.now() >= current.expiresAt) return false;
    return (
      rejectedAuthorization === undefined ||
      `Bearer ${current.accessToken}` !== rejectedAuthorization
    );
  };
  const recoverAuth = (getRejectedAuthorization: () => string | undefined) =>
    Effect.gen(function* () {
      yield* owned;
      const rejectedAuthorization = getRejectedAuthorization();
      if (hasRotatedToken(rejectedAuthorization)) return;
      const result = yield* tokens.refreshToken("wallabag");
      yield* owned;
      if (result.success) return;
      if (hasRotatedToken(rejectedAuthorization)) return;
      if (result.requiresReauth) return yield* authenticate;
      return yield* Effect.fail(result.failure ?? new CredentialsFailure("wallabag.refresh"));
    });
  if (!tokens.getTokenMetadata("wallabag")) yield* authenticate;
  const authorization = Effect.gen(function* () {
    yield* owned;
    const access = yield* tokens.getAccessToken("wallabag");
    yield* owned;
    if (!access) return yield* Effect.fail(new CredentialsFailure("wallabag.request"));
    // Wallabag issues token_type "bearer" but its OAuth server only matches "Bearer".
    return `Bearer ${access}`;
  });
  const request = (
    endpoint: string,
    options: Omit<EffectRequest, "url" | "authorization" | "recoverAuth">,
  ) =>
    Effect.suspend(() => {
      let rejectedAuthorization: string | undefined;
      return requestJson({
        ...options,
        url: `${baseUrl}${endpoint}`,
        authorization: Effect.gen(function* () {
          rejectedAuthorization = undefined;
          return yield* authorization;
        }),
        recoverAuth: recoverAuth(() => rejectedAuthorization),
        onAuthRejected: (header) =>
          Effect.gen(function* () {
            rejectedAuthorization = header;
            yield* onAuthRejected(header);
          }),
        authRetries: 2,
      });
    });
  const toArticle = (
    item: v.InferOutput<typeof wallabagItemSchema>,
    url: string,
    fallbackGivenUrl?: string,
  ): Article => {
    const candidateGivenUrl = item.given_url?.trim();
    const fallback = fallbackGivenUrl?.trim();
    const givenUrl =
      candidateGivenUrl && candidateGivenUrl !== url
        ? candidateGivenUrl
        : fallback && fallback !== url
          ? fallback
          : undefined;
    return {
      id: String(item.id),
      title: item.title?.trim() || url,
      url,
      ...(givenUrl ? { givenUrl } : {}),
      created_at: toUtc(item.created_at),
    };
  };
  const toArticles = (items: readonly v.InferOutput<typeof wallabagItemSchema>[]) => {
    const result: Article[] = [];
    for (const item of items) {
      const url = item.url?.trim() || item.given_url?.trim();
      if (url) result.push(toArticle(item, url));
    }
    return result;
  };
  const page = Effect.fn("wallabag.page")(function* (
    params: URLSearchParams,
    onServerTime?: (time: string) => void,
  ) {
    const data = yield* request(`/api/entries.json?${params}`, {
      operation: "wallabag.sync",
      onServerTime,
    });
    const parsed = yield* validate(wallabagSyncResponseSchema, data, "wallabag.sync");
    if ("error" in parsed) return yield* Effect.fail(new HttpFailure("wallabag.sync", 200));
    return parsed;
  });
  const adapter: EffectAdapter = {
    saveArticle: Effect.fn("wallabag.save")(function* (article: SavingArticle) {
      // Wallabag 2.7+ treats an empty title as null, overwriting the scraped title.
      const body = article.title.trim()
        ? { url: article.url, title: article.title }
        : { url: article.url };
      const data = yield* request("/api/entries.json", {
        operation: "wallabag.save",
        mutation: "save",
        timeoutMs: 60_000,
        confirms: (payload) => v.is(wallabagItemSchema, payload),
        init: {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      });
      const parsed = yield* validate(wallabagItemSchema, data, "wallabag.save");
      const url = parsed.url?.trim() || parsed.given_url?.trim() || article.url;
      return toArticle(parsed, url, article.url);
    }),
    deleteArticle: Effect.fn("wallabag.delete")(function* (id: number | string) {
      yield* request(`/api/entries/${encodeURIComponent(String(id))}.json`, {
        operation: "wallabag.delete",
        mutation: "delete",
        init: { method: "DELETE" },
      }).pipe(
        Effect.catchIf(
          (error) => error instanceof HttpFailure && error.status === 404,
          () =>
            Effect.gen(function* () {
              reportRemoteOutcome("delete", "succeeded");
              yield* recordMutationSuccess("delete");
              yield* storageHealthy;
            }),
        ),
      );
    }),
    sync: Effect.fn("wallabag.sync")(function* (options?: SyncOptions) {
      const elapsed = options?.lastFullSyncTimestamp
        ? Date.now() - options.lastFullSyncTimestamp
        : undefined;
      // Full syncs wait for idle, but not past 48h: an always-active browser would never reconcile deletions.
      const overdue = elapsed !== undefined && elapsed >= 2 * 86400000;
      const mode =
        options?.mode ??
        (elapsed === undefined || overdue || (elapsed >= 86400000 && options?.isBrowserIdle)
          ? "overwrite"
          : "update");
      const reason = options?.mode
        ? "explicit_mode"
        : elapsed === undefined
          ? "first_sync"
          : overdue
            ? "48h_overdue"
            : mode === "overwrite"
              ? "24h_idle"
              : "incremental";
      logger.info("Wallabag sync mode decision", {
        mode,
        reason,
        timeSinceLastFullSync: elapsed,
        isBrowserIdle: options?.isBrowserIdle,
      });
      const params = new URLSearchParams({
        page: "1",
        perPage: String(WALLABAG_SYNC_PER_PAGE),
        detail: "metadata",
        sort: "created",
        order: "asc",
      });
      // Wallabag's since filter excludes deletions; only a full snapshot reconciles them.
      if (mode === "update" && options?.lastSyncTimestamp) {
        const parsedMs = Date.parse(options.lastSyncTimestamp);
        if (Number.isFinite(parsedMs)) {
          const since = Math.max(0, Math.floor(parsedMs / 1000) - WALLABAG_SINCE_OVERLAP_SECONDS);
          params.set("since", String(since));
        }
      }
      let serverTime: string | undefined;
      const first = yield* page(params, (time) => {
        serverTime ??= time;
      });
      const articlesById = new Map<string, Article>();
      const readIds = new Set<string>();
      const collect = (items: readonly v.InferOutput<typeof wallabagItemSchema>[]) => {
        for (const item of items) readIds.add(String(item.id));
        for (const article of toArticles(items)) {
          articlesById.set(String(article.id), article);
        }
      };
      collect(first._embedded.items);
      let totalPages = first.pages;
      let expected = first.total;
      if (first._embedded.items.length > 0) {
        // Responses are used in page order, exactly as if fetched one by one. An entry edited
        // mid-sync joins an incremental sync's results at its creation date and moves each later
        // entry one place on, so a later page fetched before the edit misses the entry pushed onto
        // it. A full sync only grows at its end, where new entries go: its pages come a few at a time.
        const concurrency = mode === "overwrite" ? WALLABAG_SYNC_PAGE_CONCURRENCY : 1;
        let index = 2;
        pages: while (index <= totalPages) {
          const batch: number[] = [];
          for (let n = index; n <= totalPages && batch.length < concurrency; n++) batch.push(n);
          const responses = yield* Effect.forEach(
            batch,
            (n) => {
              const pageParams = new URLSearchParams(params);
              pageParams.set("page", String(n));
              return page(pageParams).pipe(
                Effect.catchIf(
                  (error) => error instanceof HttpFailure && error.status === 404,
                  () => Effect.succeed(null),
                ),
              );
            },
            { concurrency: "unbounded" },
          );
          for (const [i, next] of responses.entries()) {
            // An earlier page reported fewer pages: the sequential loop would have stopped.
            if (batch[i] > totalPages) break pages;
            if (!next || next._embedded.items.length === 0) {
              // Entries deleted mid-sync shift later ones onto pages already read, and an
              // update advances lastSyncTimestamp past whatever it missed: keep the previous list.
              if (readIds.size < first.total)
                return yield* Effect.fail(new IncompleteSnapshotFailure("wallabag.sync"));
              break pages;
            }
            collect(next._embedded.items);
            expected = Math.max(expected, next.total);
            totalPages = next.pages;
          }
          index += batch.length;
        }
      }
      if (readIds.size < expected)
        return yield* Effect.fail(new IncompleteSnapshotFailure("wallabag.sync"));
      const articles = [...articlesById.values()];
      return {
        articles,
        mode,
        serverTime,
        metadata: {
          totalFetched: articles.length,
          totalProcessed: articles.length,
          lastSyncTimestamp: new Date().toISOString(),
          apiVersion: "2.0",
          syncDecision: {
            reason,
            wasFullSync: mode === "overwrite",
            timeSinceLastFullSync: elapsed,
            isBrowserIdle: options?.isBrowserIdle,
          },
        },
      };
    }),
    testConnection: Effect.gen(function* () {
      const data = yield* request("/api/entries.json?page=1&perPage=1&detail=metadata", {
        operation: "wallabag.testConnection",
        timeoutMs: 10000,
      });
      const parsed = yield* validate(wallabagSyncResponseSchema, data, "wallabag.testConnection");
      if ("error" in parsed)
        return yield* Effect.fail(new HttpFailure("wallabag.testConnection", 200));
      yield* storageHealthy;
      return true as const;
    }),
  };
  yield* storageHealthy;
  // Invalidation during the acquisition's own token persistence must not return a ready adapter.
  yield* owned;
  return adapter;
}) satisfies (
  settings: WallabagSettings,
  tokens?: TokenManager,
) => Effect.Effect<EffectAdapter, AcquisitionError>;
