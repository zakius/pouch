import { Effect } from "effect";
import * as v from "valibot";
import { linkaceConfigSchema, linkaceSettingsSchema } from "../../../utils/settings-schemas";
export { linkaceConfigSchema, linkaceSettingsSchema };
import type { Article } from "../../../types/common";
import { setLocal } from "../../../utils/fatal-storage";
import { logger } from "../../../utils/logger";
import { hashAccountIdentity } from "../../token-manager";
import { requestJson, validate } from "../effect-api-client";
import {
  BrowserFailure,
  ConfigurationFailure,
  FatalStorageFailure,
  IncompleteSnapshotFailure,
  ProviderFailure,
  localRead,
  missingIsDeleted,
  recordMutationSuccess,
  storageHealthy,
  storagePromise,
  type AcquisitionError,
  type EffectAdapter,
  type TransportError,
} from "../effect-adapter";
import type { SavingArticle, SyncOptions } from "../read-it-later-adapter";

export type LinkaceSettings = v.InferInput<typeof linkaceSettingsSchema>;
export type LinkaceConfig = v.InferInput<typeof linkaceConfigSchema>;

const linkaceLinkSchema = v.object({
  user_id: v.optional(v.number()),
  id: v.number(),
  url: v.string(),
  title: v.string(),
  description: v.optional(v.nullable(v.string())),
  created_at: v.string(),
  updated_at: v.optional(v.nullable(v.string())),
  lists: v.optional(v.array(v.object({ id: v.number(), name: v.string() }))),
  tags: v.optional(v.array(v.object({ id: v.number(), name: v.string() }))),
  visibility: v.optional(v.number()),
  check_disabled: v.optional(v.union([v.boolean(), v.number()])),
  status: v.optional(v.number()),
  icon: v.optional(v.nullable(v.string())),
  thumbnail: v.optional(v.nullable(v.string())),
});
const linkaceErrorSchema = v.object({ message: v.string() });
const linkaceUrlValidationErrorSchema = v.object({
  message: v.optional(v.string()),
  errors: v.object({
    url: v.pipe(v.array(v.string()), v.minLength(1)),
  }),
});
/** LinkAce answers a created link either wrapped in `data` or as the bare link. */
const linkaceSaveResponseSchema = v.union([
  v.object({ data: linkaceLinkSchema }),
  linkaceLinkSchema,
]);
/** Page totals come from `meta`, from Laravel's flat paginator fields, or not at all. */
const linkacePageSchema = v.object({
  data: v.array(linkaceLinkSchema),
  total: v.optional(v.number()),
  current_page: v.optional(v.number()),
  last_page: v.optional(v.number()),
  meta: v.optional(
    v.object({
      total: v.optional(v.number()),
      current_page: v.optional(v.number()),
      last_page: v.number(),
    }),
  ),
});
/** LinkAce trash listings return either a bare array or a paginated `{ data }` envelope. */
const linkaceTrashLinksSchema = v.union([v.array(linkaceLinkSchema), linkacePageSchema]);
const LINKACE_SYNC_PER_PAGE = 200;
const MAX_TRASH_PAGES = 10;
const LINKACE_OWNER_KEY = "linkaceOwner";
const linkaceOwnerSchema = v.object({ account: v.string(), id: v.number() });

type LinkaceLink = v.InferOutput<typeof linkaceLinkSchema>;

/** A `message` envelope without `data` is a definitive rejection; the message may echo request data. */
const providerFailure = (operation: string) => (data: unknown) =>
  v.is(linkaceErrorSchema, data) && !("data" in data) ? new ProviderFailure(operation) : undefined;

/** Restore responses may return a 200 `{ message }` confirmation; only error statuses reject. */
const restoreProviderFailure = (operation: string) => (data: unknown, status: number) =>
  status >= 400 && v.is(linkaceErrorSchema, data) && !("data" in data)
    ? new ProviderFailure(operation)
    : undefined;

const toArticle = (item: LinkaceLink): Article => ({
  id: item.id,
  title: item.title,
  url: item.url,
  created_at: item.created_at,
});

/** The static API token never enters TokenManager, so it cannot reach refresh or token removal. */
export const createLinkaceAdapter = Effect.fn("linkace.acquire")(function* (
  settings: LinkaceSettings,
) {
  const parsed = v.safeParse(linkaceSettingsSchema, settings);
  const token = parsed.success ? parsed.output.apiConfig.token.trim() : "";
  // A missing token must not degrade into an unauthenticated request.
  if (!parsed.success || !token || /[\r\n]/.test(token))
    return yield* Effect.fail(new ConfigurationFailure("linkace.acquire"));
  const apiUrl = parsed.output.apiConfig.url
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/api\/v2$/i, "");
  const authorization = Effect.succeed(`Bearer ${token}`);

  const request = (
    operation: string,
    endpoint: string,
    options: {
      init?: RequestInit;
      mutation?: "save" | "delete";
      timeoutMs?: number;
      confirms?: v.GenericSchema;
      providerFailure?: (data: unknown, status: number) => ProviderFailure | undefined;
    } = {},
  ) => {
    const { confirms } = options;
    const method = (options.init?.method ?? "GET").toUpperCase();
    const needsContentType = method !== "GET" || options.init?.body !== undefined;
    return requestJson({
      operation,
      url: `${apiUrl}${endpoint}`,
      // Without Accept, Laravel answers rejected authentication with a login redirect, not 401.
      // LinkAce >= 2.1.4 rejects any non-GET request without Content-Type: application/json with 415.
      init: {
        ...options.init,
        headers: {
          Accept: "application/json",
          ...(needsContentType ? { "Content-Type": "application/json" } : {}),
        },
      },
      mutation: options.mutation,
      timeoutMs: options.timeoutMs,
      authorization,
      providerFailure: options.providerFailure ?? providerFailure(operation),
      confirms: confirms && ((data) => v.is(confirms, data)),
    });
  };

  const findTrashedLink = (url: string) =>
    Effect.gen(function* () {
      const perPage = 30;
      const seen = new Set<number>();
      for (let page = 1; page <= MAX_TRASH_PAGES; page++) {
        const query = new URLSearchParams({
          per_page: String(perPage),
          page: String(page),
        });
        const data = yield* request("linkace.save", `/api/v2/trash/links?${query.toString()}`);
        const result = yield* validate(linkaceTrashLinksSchema, data, "linkace.save");
        if (Array.isArray(result)) return result.find((item) => item.url === url);
        const match = result.data.find((item) => item.url === url);
        if (match) return match;
        if (result.data.length > 0 && result.data.every((item) => seen.has(item.id))) break;
        for (const item of result.data) seen.add(item.id);
        const lastPage = result.meta?.last_page ?? result.last_page;
        if (lastPage === undefined ? result.data.length < perPage : page >= lastPage)
          return undefined;
        if (result.data.length === 0) break;
      }
      return yield* Effect.fail(new IncompleteSnapshotFailure("linkace.save"));
    });

  // LinkAce lists other users' shared links too, and has no endpoint that names the token's user.
  // A created link, a private link, a trashed link or a rejected duplicate shows who it is. The ID
  // is stored, so a restarted worker still knows which public links are the user's own.
  const account = yield* Effect.tryPromise({
    try: () => hashAccountIdentity(`${apiUrl}\n${token}`),
    catch: () => new BrowserFailure("account identity", "crypto"),
  });
  const storedOwner = (yield* localRead("read LinkAce user", LINKACE_OWNER_KEY).pipe(
    Effect.catchTag("BrowserFailure", () => Effect.succeed<Record<string, unknown>>({})),
  ))[LINKACE_OWNER_KEY];
  let ownerId =
    v.is(linkaceOwnerSchema, storedOwner) && storedOwner.account === account
      ? storedOwner.id
      : undefined;
  const rememberOwner = (id: number | undefined, operation: "save" | "sync") =>
    Effect.gen(function* () {
      if (id === undefined || id === ownerId) return;
      yield* storagePromise(() =>
        setLocal(
          "remember LinkAce user",
          { [LINKACE_OWNER_KEY]: { account, id } },
          "succeeded",
          operation,
        ),
      );
      ownerId = id;
    });

  /** Ownership only refines the list, so a failed lookup must not fail the sync. */
  const findOwnerInTrash = request("linkace.sync", "/api/v2/trash/links").pipe(
    Effect.flatMap((data) => validate(linkaceTrashLinksSchema, data, "linkace.sync")),
    // The trash only ever holds the token user's links.
    Effect.map((trash) => (Array.isArray(trash) ? trash : trash.data)[0]?.user_id),
    Effect.catchIf(
      (error): error is Exclude<TransportError, FatalStorageFailure> =>
        !(error instanceof FatalStorageFailure),
      () => Effect.succeed(undefined),
    ),
  );

  /**
   * LinkAce rejects a URL only if this user already has it, listed or in the trash. If the trash
   * does not hold it, a single match in the list is theirs.
   */
  const findOwnLink = (url: string) =>
    Effect.gen(function* () {
      const query = new URLSearchParams({ query: url, per_page: String(LINKACE_SYNC_PER_PAGE) });
      const data = yield* request("linkace.save", `/api/v2/search/links?${query.toString()}`);
      const result = yield* validate(linkacePageSchema, data, "linkace.save");
      const more = (result.meta?.last_page ?? result.last_page ?? 1) > 1;
      if (more || result.data.length >= LINKACE_SYNC_PER_PAGE) return undefined;
      const matches = result.data.filter((item) => item.url === url);
      const own = matches.filter((item) => item.visibility === 3 || item.user_id === ownerId);
      const candidates = ownerId === undefined && own.length === 0 ? matches : own;
      return candidates.length === 1 ? candidates[0] : undefined;
    });

  /** A lookup that cannot answer leaves the duplicate rejection as the result of the save. */
  const orRejection = <A>(
    lookup: Effect.Effect<A, TransportError | IncompleteSnapshotFailure>,
    rejection: ProviderFailure,
  ) =>
    lookup.pipe(
      Effect.mapError((error) => {
        if (error instanceof FatalStorageFailure) return error;
        logger.debug("LinkAce lookup after 422 failed", { code: error._tag });
        return rejection;
      }),
    );
  const adapter: EffectAdapter = {
    saveArticle: Effect.fn("linkace.save")(function* (article: SavingArticle) {
      let urlConflict = false;
      const payload = article.title.trim()
        ? { url: article.url, title: article.title }
        : { url: article.url };
      return yield* request("linkace.save", "/api/v2/links", {
        mutation: "save",
        confirms: linkaceSaveResponseSchema,
        providerFailure: (data, status) => {
          if (status === 422 && v.is(linkaceUrlValidationErrorSchema, data)) {
            urlConflict = true;
            return new ProviderFailure("linkace.save");
          }
          urlConflict = false;
          return providerFailure("linkace.save")(data);
        },
        init: {
          method: "POST",
          body: JSON.stringify(payload),
        },
      }).pipe(
        Effect.flatMap((data) => validate(linkaceSaveResponseSchema, data, "linkace.save")),
        Effect.flatMap((saved) => {
          const item = "data" in saved ? saved.data : saved;
          return rememberOwner(item.user_id, "save").pipe(Effect.as(toArticle(item)));
        }),
        Effect.catchIf(
          (error): error is ProviderFailure => urlConflict && error instanceof ProviderFailure,
          (error) =>
            Effect.gen(function* () {
              const trashed = yield* orRejection(findTrashedLink(article.url), error);
              if (!trashed) {
                const own = yield* orRejection(findOwnLink(article.url), error);
                if (!own) return yield* Effect.fail(error);
                yield* rememberOwner(own.user_id, "save");
                yield* recordMutationSuccess("save");
                return { ...toArticle(own), reused: true };
              }
              const restored = yield* request("linkace.save", "/api/v2/trash/restore", {
                mutation: "save",
                confirms: v.union([
                  v.strictObject({}),
                  v.strictTuple([]),
                  v.strictObject({ message: v.string() }),
                  v.pipe(
                    linkaceSaveResponseSchema,
                    v.check((link) => ("data" in link ? link.data : link).id === trashed.id),
                  ),
                ]),
                providerFailure: restoreProviderFailure("linkace.save"),
                init: {
                  method: "PATCH",
                  body: JSON.stringify({ model: "link", id: trashed.id }),
                },
              });
              const parsed = v.safeParse(linkaceSaveResponseSchema, restored);
              const item = !parsed.success
                ? trashed
                : "data" in parsed.output
                  ? parsed.output.data
                  : parsed.output;
              yield* rememberOwner(item.user_id ?? trashed.user_id, "save");
              return toArticle(item);
            }),
        ),
      );
    }),
    deleteArticle: Effect.fn("linkace.delete")(function* (id: number | string) {
      yield* request("linkace.delete", `/api/v2/links/${encodeURIComponent(String(id))}`, {
        mutation: "delete",
        init: { method: "DELETE" },
      }).pipe(missingIsDeleted);
    }),
    /**
     * LinkAce v2's `GET /api/v2/links` has no `created_after` or `modified_since` filter, so every
     * sync walks the full listing ordered by ascending ID and returns `"overwrite"` mode regardless
     * of the requested mode so callers always reconcile deletions.
     *
     * Without a page total, a short page ends the listing. A mismatched `current_page` or a
     * non-empty page of only already-seen links means the server ignored `page`, so sync fails
     * instead of looping.
     */
    sync: Effect.fn("linkace.sync")(function* (_options?: SyncOptions) {
      const perPage = LINKACE_SYNC_PER_PAGE;
      const query = new URLSearchParams({
        per_page: String(perPage),
        order_by: "id",
        order_dir: "asc",
      });
      const links: LinkaceLink[] = [];
      const seen = new Set<number>();
      let expected = 0;
      for (let page = 1; ; page++) {
        // Keeps the one-request-per-second pacing for LinkAce's default 60 req/min rate limit.
        if (page > 1) yield* Effect.sleep(1000);
        query.set("page", String(page));
        const data = yield* request("linkace.sync", `/api/v2/links?${query.toString()}`);
        const result = yield* validate(linkacePageSchema, data, "linkace.sync");
        const currentPage = result.meta?.current_page ?? result.current_page;
        if (currentPage !== undefined && currentPage !== page)
          return yield* Effect.fail(new IncompleteSnapshotFailure("linkace.sync"));
        let added = 0;
        for (const item of result.data) {
          if (seen.has(item.id)) continue;
          seen.add(item.id);
          if (item.visibility === 3) yield* rememberOwner(item.user_id, "sync");
          links.push(item);
          added++;
        }
        if (result.data.length > 0 && added === 0)
          return yield* Effect.fail(new IncompleteSnapshotFailure("linkace.sync"));
        const lastPage = result.meta?.last_page ?? result.last_page;
        expected = Math.max(expected, result.meta?.total ?? result.total ?? 0);
        if (!result.data.length && lastPage !== undefined && page < lastPage)
          return yield* Effect.fail(new IncompleteSnapshotFailure("linkace.sync"));
        if (lastPage === undefined ? result.data.length !== perPage : page >= lastPage) break;
      }
      if (seen.size < expected)
        return yield* Effect.fail(new IncompleteSnapshotFailure("linkace.sync"));
      if (ownerId === undefined && links.some((item) => item.user_id !== undefined))
        yield* rememberOwner(yield* findOwnerInTrash, "sync");
      const articles = links.map((item) => {
        const article = toArticle(item);
        if (item.visibility !== 3 && (ownerId === undefined || item.user_id !== ownerId))
          article.excludeFromReconciliation = true;
        return article;
      });
      return {
        articles,
        mode: "overwrite" as const,
        metadata: {
          totalFetched: articles.length,
          totalProcessed: articles.length,
          lastSyncTimestamp: new Date().toISOString(),
          apiVersion: "2.0",
        },
      };
    }),
    testConnection: Effect.gen(function* () {
      const data = yield* request("linkace.testConnection", "/api/v2/links?per_page=1", {
        timeoutMs: 10000,
      });
      yield* validate(linkacePageSchema, data, "linkace.testConnection");
      yield* storageHealthy;
      return true as const;
    }),
  };
  yield* storageHealthy;
  return adapter;
}) satisfies (settings: LinkaceSettings) => Effect.Effect<EffectAdapter, AcquisitionError>;
