import { Cause, Effect, Exit, Fiber, Semaphore } from "effect";
import {
  ConfigurationFailure,
  CredentialsFailure,
  FatalStorageFailure,
  HttpFailure,
  NetworkFailure,
  PermissionFailure,
  ProviderFailure,
  RateLimitFailure,
  forkDetachLogged,
  localRead,
  storageHealthy,
  storageHealthyAfter,
  storagePromise,
  type AdapterError,
  type BrowserFailure,
  type EffectAdapter,
} from "./api/effect-adapter";
import { isTransientError } from "./api/effect-api-client";
import {
  reportRemoteOutcome,
  setLocal,
  removeLocal,
  storageShutdownSignal,
  type RemoteOutcome,
} from "../utils/fatal-storage";
import type { Article, ArticleContent } from "../types/common";
import { getReadyAdapter } from "../utils/adapter-factory";
import {
  backendAcceptsContentUpload,
  backendKeepsLocalContent,
  backendNeedsContentCapture,
} from "../utils/content-policy";
import { deleteStoredContent, findStoredContent, putStoredContent } from "../utils/content-store";
import { logger } from "../utils/logger";
import { POPUP_PREVIEW_KEY, newestArticles, type PopupPreview } from "../utils/popup-preview";
import type { Settings } from "../utils/settings";
import { canonicalizeUrl, getCanonicalCacheGeneration } from "../utils/url-helpers";
import type { SavingArticle, SyncOptions, SyncResult } from "./api/read-it-later-adapter";
import {
  appendChange,
  emptyChanges,
  loadStoredArticles,
  sameArticle,
  type ArticleChanges,
} from "./article-changes";
import type { TokenManager } from "./token-manager";

type Mutation = { type: "save"; article: Article } | { type: "delete"; id: number | string };
type Remote = [outcome: RemoteOutcome, operation: string];
type Synced = { items: Article[]; total: number; syncResult: SyncResult };
type LocalError = BrowserFailure | ConfigurationFailure | FatalStorageFailure;

/** Every URL a saved article may be looked up by, for local content lookup/cleanup. */
const articleContentUrls = (article: Article | undefined): string[] =>
  article
    ? [article.url, article.canonicalUrl, article.canonicalGivenUrl, article.givenUrl].filter(
        (u): u is string => typeof u === "string" && u.length > 0,
      )
    : [];

export interface RetryConfig {
  /** Fast in-memory retries for an initial save attempt before deferring to the durable outbox. */
  readonly maxRetries: number;
  /** Short retries for delete/removal before giving up and rolling back. */
  readonly deleteMaxRetries: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  /** Base backoff for durable outbox alarm retries (doubles up to outboxMaxDelayMs). */
  readonly outboxBaseDelayMs: number;
  readonly outboxMaxDelayMs: number;
}

const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  deleteMaxRetries: 2,
  baseDelayMs: 500,
  maxDelayMs: 5_000,
  outboxBaseDelayMs: 60_000,
  // Repeating an uncertain save first downloads the whole list, so a save that never works must
  // become rare.
  outboxMaxDelayMs: 6 * 60 * 60_000,
};

/** Wait after a full listing failed before an uncertain save asks for another. */
const FAILED_LISTING_DELAY_MS = 15 * 60_000;

const OPTIMISTIC_ID_PREFIX = "pending:";
let optimisticIdSeq = 0;

function nextOptimisticId(): string {
  return `${OPTIMISTIC_ID_PREFIX}${Date.now().toString(36)}-${++optimisticIdSeq}`;
}

export function isOptimisticId(id: number | string): boolean {
  return typeof id === "string" && id.startsWith(OPTIMISTIC_ID_PREFIX);
}

/** Durable unsynced save stored per account in `storage.local` until confirmed by the backend. */
export interface PendingSaveEntry {
  readonly optimisticId: string;
  readonly article: Article;
  readonly saving: SavingArticle;
  readonly createdAt: number;
  reconcileFirst?: boolean;
  attempts: number;
  nextRetryAt: number;
  lastError?: string;
  needsAttention?: boolean;
}

export interface PendingSaveStatus {
  readonly needsAttention: boolean;
  readonly lastError?: string;
}

export type CacheChangeEvent =
  | { readonly type: "optimisticSave"; readonly article: Article }
  | { readonly type: "optimisticDelete"; readonly id: number | string; readonly article?: Article }
  | { readonly type: "reconciledSave"; readonly optimisticId: string; readonly article: Article }
  | {
      readonly type: "saveDeferred";
      readonly optimisticId: string;
      readonly article: Article;
      readonly error: Error;
      readonly needsAttention: boolean;
    }
  | { readonly type: "rollbackDelete"; readonly article: Article; readonly error: Error }
  | { readonly type: "synced"; readonly total: number }
  /** Sync has started to fail for a reason that only the user can fix. */
  | { readonly type: "syncBlocked"; readonly error: Error };

/** Why every sync since `since` failed. */
interface SyncFailure {
  readonly message: string;
  readonly needsUser: boolean;
  readonly since: number;
}
/** Outages pass; a sync that keeps failing this long is worth telling the user about. */
const SYNC_OUTAGE_MS = 24 * 60 * 60_000;

export interface OptimisticSaveResult {
  readonly article: Article;
  readonly optimistic: boolean;
  /** Completes once the background remote save (including retries and reconciliation/rollback) settles. */
  readonly done: Effect.Effect<void>;
}

export interface OptimisticDeleteResult {
  readonly success: true;
  readonly id: number | string;
  readonly optimistic: boolean;
  /** Completes once the background remote delete (including retries and rollback) settles. */
  readonly done: Effect.Effect<void>;
}

const canonical = (url: string) => storagePromise(() => canonicalizeUrl(url));

/**
 * Runs work once for concurrent callers in a detached fiber. Interrupting one caller leaves the
 * work running for the others, and every caller sees its original success or failure. Fatal
 * storage shutdown still interrupts it.
 */
class Shared<A, E> {
  private fiber: Fiber.Fiber<A, E> | undefined;
  constructor(private readonly keepSuccess: boolean) {}

  get running(): boolean {
    return this.fiber !== undefined;
  }

  join(work: () => Effect.Effect<A, E>): Effect.Effect<A, E> {
    return Effect.suspend(() => {
      if (this.fiber) return Fiber.join(this.fiber);
      return Effect.forkDetach(Effect.suspend(work)).pipe(
        Effect.flatMap((fiber) => {
          // The fork can yield to another caller first; a fiber that hasn't started costs nothing.
          if (this.fiber) {
            fiber.interruptUnsafe();
            return Fiber.join(this.fiber);
          }
          this.fiber = fiber;
          const shutdown = storageShutdownSignal();
          const stop = () => fiber.interruptUnsafe();
          shutdown.addEventListener("abort", stop, { once: true });
          if (shutdown.aborted) stop();
          // Runs at once if the fiber already exited.
          fiber.addObserver((exit) => {
            shutdown.removeEventListener("abort", stop);
            // Callers may all have left; Effect does not report a detached fiber that dies.
            if (Exit.isFailure(exit) && Cause.hasDies(exit.cause))
              logger.error("Shared background work died:", Cause.pretty(exit.cause));
            if (this.fiber === fiber && !(this.keepSuccess && Exit.isSuccess(exit)))
              this.fiber = undefined;
          });
          return Fiber.join(fiber);
        }),
      );
    });
  }
}

type CanonicalIndex = {
  readonly articles: Article[];
  readonly generation: number;
  readonly byCanonical: Map<string, Article>;
};

type RawIndex = {
  readonly articles: Article[];
  readonly byUrl: Map<string, Article>;
};

type SortedIndex = {
  readonly articles: Article[];
  readonly sorted: Article[];
  searchHaystacks?: string[];
};

type KnownArticleCanonicals = {
  readonly url: string;
  readonly givenUrl?: string;
};

type PendingOptimisticSave = {
  readonly optimisticId: string;
  readonly article: Article;
  cancelledByDelete: boolean;
};

type PendingOptimisticDelete = {
  readonly id: string;
  readonly snapshot: Article;
  readonly index: number;
};

type RemoteLockEntry = {
  readonly semaphore: Semaphore.Semaphore;
  waiters: number;
};

/** One account's state. A different account identity retires it, so its late work never commits. */
type Account = {
  /** Same-identity settings changes apply in place, so in-flight work still commits. */
  settings: Settings;
  readonly keys: AccountStorageKeys;
  retired: boolean;
  readonly adapter: Shared<EffectAdapter, AdapterError>;
  readonly sync: Shared<Synced, AdapterError>;
  articles?: Article[];
  /** The stored change log on top of the stored snapshot; undefined while there is no snapshot. */
  changes?: ArticleChanges;
  canonicalIndex?: CanonicalIndex;
  rawIndex?: RawIndex;
  sortedIndex?: SortedIndex;
  /** Canonical URLs computed in-memory under a specific cache generation. */
  knownCanonicals?: {
    generation: number;
    byArticle: WeakMap<Article, KnownArticleCanonicals>;
  };
  timestamps?: {
    last: string | null;
    full: number | null;
    watermark?: number;
    verifyDeletes?: boolean;
    failure?: SyncFailure;
  };
  /** Mutations committed while a sync fetches; its commit replays them onto the snapshot. */
  pending: Mutation[];
  /** Active in-flight optimistic saves keyed by their temporary optimistic ID. */
  readonly optimisticSaves: Map<string, PendingOptimisticSave>;
  /** Durable per-account unsynced saves persisted in storage.local (undefined until loaded). */
  outbox?: Map<string, PendingSaveEntry>;
  /** Active in-flight optimistic deletes keyed by String(id). */
  readonly optimisticDeletes: Map<string, PendingOptimisticDelete>;
  /** Maps reconciled optimistic IDs -> real server IDs so late deletes by optimistic ID still resolve. */
  readonly reconciledIds: Map<string, number | string>;
  /** Per-URL/ID locks so save->delete or delete->save execute in exact causal order remotely. */
  readonly remoteLocks: Map<string, RemoteLockEntry>;
  /** Detached background mutation fibers so callers/tests can await settlement. */
  readonly inFlightMutations: Set<Fiber.Fiber<void, never>>;
};

export interface AccountStorageKeys {
  articles: string;
  articleChanges: string;
  lastSyncTimestamp: string;
  lastFullSyncTimestamp: string;
  pendingSaves: string;
  watermark: string;
  verifyDeletes: string;
  syncFailure: string;
}

export function getAccountIdentity(settings: Settings): string {
  // Keep the schema order used by existing storage keys even for reordered inputs.
  const order = [
    "url",
    "clientId",
    "clientSecret",
    "token",
    "consumerKey",
    "consumerSecret",
    "username",
    "password",
    "includeArchived",
  ];
  const entries = Object.entries(settings.apiConfig).sort(
    ([a], [b]) => order.indexOf(a) - order.indexOf(b) || a.localeCompare(b),
  );
  return JSON.stringify({ backend: settings.backend, apiConfig: Object.fromEntries(entries) });
}

export function getAccountStorageKeys(settings: Settings): AccountStorageKeys {
  const identity = getAccountIdentity(settings);
  let hash = 0x811c9dc5;
  for (let i = 0; i < identity.length; i++) {
    hash ^= identity.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const suffix = (hash >>> 0).toString(36);
  return {
    articles: `articles:${suffix}`,
    articleChanges: `articleChanges:${suffix}`,
    lastSyncTimestamp: `lastSyncTimestamp:${suffix}`,
    lastFullSyncTimestamp: `lastFullSyncTimestamp:${suffix}`,
    watermark: `syncWatermark:${suffix}`,
    verifyDeletes: `verifyDeletes:${suffix}`,
    syncFailure: `syncFailure:${suffix}`,
    pendingSaves: `pendingSaves:${suffix}`,
  };
}

/** Removes cached articles, sync timestamps, and empty queues left behind by other accounts. */
export const removeStaleAccountKeys = Effect.fn("repository.removeStale")(function* (
  settings: Settings,
) {
  const keys = getAccountStorageKeys(settings);
  const current = new Set(Object.values(keys));
  const prefixes = [
    "articles",
    "articleChanges",
    "lastSyncTimestamp",
    "lastFullSyncTimestamp",
    "pendingSaves",
    "syncWatermark",
    "verifyDeletes",
    "syncFailure",
  ];
  const local = yield* localRead("read stale account data", null);
  const stale = Object.keys(local).filter((key) => {
    // Only a confirmed transfer may retire a nonempty queue. A synced settings
    // change has no interactive confirmation and must leave the original intact.
    const value = local[key];
    if (key.startsWith("pendingSaves:") && Array.isArray(value) && value.length) return false;
    return !current.has(key) && prefixes.some((p) => key === p || key.startsWith(`${p}:`));
  });
  const preview = local[POPUP_PREVIEW_KEY] as Partial<PopupPreview> | undefined;
  if (preview !== undefined && preview?.account !== keys.articles) stale.push(POPUP_PREVIEW_KEY);
  if (stale.length > 0)
    yield* storagePromise(() => removeLocal("remove stale account data", stale));
});

export class ArticlesRepository {
  private account: Account | undefined;
  /** Short local commits run one at a time across accounts; network work never holds it. */
  private readonly commits = Semaphore.makeUnsafe(1);
  private readonly retryConfig: RetryConfig;
  private readonly changeListeners = new Set<(event: CacheChangeEvent) => void>();

  /** `tokens` defaults to the shared, persisted TokenManager; pass a separate one to isolate credentials. */
  constructor(
    private readonly tokens?: TokenManager,
    retryConfig?: Partial<RetryConfig>,
  ) {
    this.retryConfig = { ...DEFAULT_RETRY_CONFIG, ...retryConfig };
  }

  onCacheChange(listener: (event: CacheChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private emitChange(event: CacheChangeEvent): void {
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch (error) {
        logger.error("Cache change listener failed:", error);
      }
    }
  }

  /** Seeds already-read local articles (snapshot and change log) if not yet hydrated. */
  seedArticles(settings: Settings, storedSnapshot: unknown, storedChanges: unknown): void {
    if (
      !this.account ||
      this.account.articles !== undefined ||
      getAccountIdentity(this.account.settings) !== getAccountIdentity(settings)
    ) {
      return;
    }
    const { articles, changes } = loadStoredArticles(storedSnapshot, storedChanges);
    this.account.articles = articles;
    this.account.changes = changes;
  }

  /** Seeds already-read durable pending saves for the active account if not yet hydrated. */
  seedPendingSaves(settings: Settings, entries: unknown): void {
    if (
      !this.account ||
      this.account.outbox !== undefined ||
      getAccountIdentity(this.account.settings) !== getAccountIdentity(settings)
    ) {
      return;
    }
    this.account.outbox = parseStoredOutbox(entries);
  }

  /** Returns status metadata for any locally persisted unsynced saves. */
  readonly getPendingSaveStatuses: Effect.Effect<Record<string, PendingSaveStatus>, LocalError> =
    Effect.gen({ self: this }, function* () {
      const account = yield* this.active();
      return pendingStatuses(yield* this.loadOutbox(account));
    });

  /**
   * Rewrites the stored popup preview if it does not match the hydrated articles, e.g. after an
   * update from a version that did not write it. Commits keep it current afterwards.
   */
  refreshPopupPreview(stored: unknown): Effect.Effect<void, LocalError> {
    const work = Effect.gen({ self: this }, function* () {
      const account = yield* this.active();
      if (account.retired) return;
      const preview = popupPreview(
        account,
        yield* this.articles(account),
        yield* this.loadOutbox(account),
      );
      if (JSON.stringify(preview) === JSON.stringify(stored)) return;
      yield* storagePromise(() =>
        setLocal("persist popup preview", { [POPUP_PREVIEW_KEY]: preview }),
      );
    });
    return Semaphore.withPermit(this.commits, work).pipe(Effect.uninterruptible);
  }

  /**
   * Flushes due durable pending saves in the outbox.
   * Transient failures reschedule with exponential backoff; articles stay safely persisted locally.
   */
  readonly flushPendingSaves = Effect.fn("repository.flushPendingSaves")(function* (
    this: ArticlesRepository,
    options?: {
      force?: boolean;
      includeNeedsAttention?: boolean;
      onNeedsAttention?: (error: Error) => void;
    },
  ) {
    const account = yield* this.active();
    const outbox = yield* this.loadOutbox(account);
    const now = Date.now();
    const due: PendingSaveEntry[] = [];
    for (const entry of outbox.values()) {
      if (account.optimisticSaves.has(entry.optimisticId)) continue;
      if (entry.needsAttention && !options?.includeNeedsAttention) continue;
      if (!options?.force && entry.nextRetryAt > now) continue;
      due.push(entry);
    }
    // A worker can stop after the server commits but before we persist the returned ID.
    // Only a complete listing can establish absence. Never replay on a failed or partial sync.
    if (due.some((entry) => entry.reconcileFirst)) {
      // A snapshot already in progress may predate the uncertain write.
      if (account.sync.running) return { remaining: outbox.size, needsRetryAlarm: true };
      const result = yield* Effect.result(
        account.sync.join(() => this.syncAccount(account, { mode: "overwrite" })),
      );
      if (result._tag === "Failure" || result.success.syncResult.mode !== "overwrite") {
        // A list that fails late costs many requests; one that fails offline costs none.
        if (result._tag === "Failure" && !(result.failure instanceof NetworkFailure))
          yield* this.commit(
            account,
            undefined,
            (articles) => Effect.succeed(articles),
            undefined,
            (pendingSaves) => {
              const nextRetryAt = Date.now() + FAILED_LISTING_DELAY_MS;
              for (const { optimisticId } of due) {
                const entry = pendingSaves.get(optimisticId);
                if (entry?.reconcileFirst)
                  pendingSaves.set(optimisticId, { ...entry, nextRetryAt });
              }
              return true;
            },
          );
        return { remaining: outbox.size, needsRetryAlarm: true };
      }
    }
    // Give untouched entries their turn before retrying a slow failure again.
    due.sort((a, b) => a.attempts - b.attempts || a.nextRetryAt - b.nextRetryAt);
    const deadline = Date.now() + 20_000;
    for (const entry of due) {
      if (Date.now() >= deadline) break;
      if (account.retired) break;
      // Earlier uploads can take minutes. A delete or sync may have removed this entry.
      if (account.outbox?.get(entry.optimisticId) !== entry) continue;
      if (account.optimisticSaves.has(entry.optimisticId)) continue;
      const pending: PendingOptimisticSave = {
        optimisticId: entry.optimisticId,
        article: entry.article,
        cancelledByDelete: false,
      };
      account.optimisticSaves.set(entry.optimisticId, pending);
      yield* this.runRemoteSaveEntry(account, entry, pending, {
        maxRetries: 1,
        onNeedsAttention: options?.onNeedsAttention,
      });
    }
    const remainingOutbox = yield* this.loadOutbox(account);
    let hasRetryable = false;
    for (const entry of remainingOutbox.values()) {
      if (!entry.needsAttention) {
        hasRetryable = true;
        break;
      }
    }
    return {
      remaining: remainingOutbox.size,
      needsRetryAlarm: hasRetryable,
    };
  });

  /** Waits for all in-flight optimistic background mutations on the current account to settle. */
  readonly waitForPendingMutations: Effect.Effect<void> = Effect.gen({ self: this }, function* () {
    const account = this.account;
    if (!account) return;
    while (account.inFlightMutations.size > 0) {
      const fibers = [...account.inFlightMutations];
      yield* Effect.forEach(fibers, (fiber) => Fiber.await(fiber), {
        concurrency: "unbounded",
        discard: true,
      });
    }
  });

  initialize(settings: Settings): void {
    logger.info("Initializing ArticlesRepository with settings:", settings);
    if (
      this.account &&
      getAccountIdentity(this.account.settings) === getAccountIdentity(settings)
    ) {
      this.account.settings = settings;
      return;
    }
    if (this.account) this.account.retired = true;
    this.account = {
      settings,
      keys: getAccountStorageKeys(settings),
      retired: false,
      adapter: new Shared(true),
      sync: new Shared(false),
      pending: [],
      optimisticSaves: new Map(),
      optimisticDeletes: new Map(),
      reconciledIds: new Map(),
      remoteLocks: new Map(),
      inFlightMutations: new Set(),
    };
  }

  /** Stops the account's work when its settings no longer apply; the next `initialize` starts anew. */
  retire(): void {
    if (this.account) this.account.retired = true;
    this.account = undefined;
  }

  /**
   * Removes other accounts' keys after in-flight commits finish, so a retired account's commit
   * that already passed its retired check cannot write its keys back.
   */
  removeStaleKeys(settings: Settings): Effect.Effect<void, LocalError> {
    return Semaphore.withPermit(this.commits, removeStaleAccountKeys(settings));
  }

  // Copy before settings change so interruption leaves a recoverable queue on either side.
  // Never reuse the old adapter or tokens. The next flush reconciles the copied entries.
  rotateCredentials<A, E>(old: Settings, next: Settings, change: Effect.Effect<A, E>) {
    return Semaphore.withPermit(
      this.commits,
      Effect.gen({ self: this }, function* () {
        const account = yield* this.active();
        if (getAccountIdentity(account.settings) !== getAccountIdentity(old)) return yield* change;
        const outbox = yield* this.loadOutbox(account);
        if (outbox.size) {
          const keys = getAccountStorageKeys(next);
          const stored = yield* localRead("read destination queue", [keys.pendingSaves]);
          const combined = parseStoredOutbox(stored[keys.pendingSaves]);
          for (const [id, entry] of outbox) combined.set(id, entry);
          const entries = Array.from(combined.values(), (entry) => ({
            ...entry,
            needsAttention: false,
            nextRetryAt: 0,
          }));
          const articles = entries.map((entry) => entry.article);
          yield* storagePromise(() =>
            setLocal("preserve pending saves", {
              [keys.pendingSaves]: entries,
              [keys.articles]: articles,
              [keys.articleChanges]: emptyChanges(articles),
            }),
          );
        }
        const result = yield* change;
        if (outbox.size && account.keys.pendingSaves !== getAccountStorageKeys(next).pendingSaves)
          yield* storagePromise(() =>
            removeLocal("retire transferred queue", [account.keys.pendingSaves]),
          );
        return result;
      }),
    );
  }

  /** Fails while the stored settings are unusable, which leaves no account to work with. */
  private active(): Effect.Effect<Account, ConfigurationFailure> {
    return Effect.suspend(() =>
      this.account
        ? Effect.succeed(this.account)
        : Effect.fail(new ConfigurationFailure("repository.account")),
    );
  }

  private adapter(account: Account): Effect.Effect<EffectAdapter, AdapterError> {
    return account.adapter.join(() => getReadyAdapter(account.settings, this.tokens));
  }

  private withRemoteLock<A, E>(
    account: Account,
    key: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> {
    return Effect.suspend(() => {
      let entry = account.remoteLocks.get(key);
      if (!entry) {
        entry = { semaphore: Semaphore.makeUnsafe(1), waiters: 0 };
        account.remoteLocks.set(key, entry);
      }
      entry.waiters++;
      const current = entry;
      return Semaphore.withPermit(current.semaphore, effect).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            current.waiters--;
            if (current.waiters === 0 && account.remoteLocks.get(key) === current) {
              account.remoteLocks.delete(key);
            }
          }),
        ),
      );
    });
  }

  private withRemoteLocks<A, E>(
    account: Account,
    keys: string[],
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> {
    return keys.reduce((locked, key) => this.withRemoteLock(account, key, locked), effect);
  }

  /** Every URL under which this article counts as saved, so a save and a delete of it never overlap. */
  private remoteLockKeys(account: Account, article: Article): string[] {
    const keys = account.settings.normalizeOnCompare
      ? [article.canonicalUrl ?? article.url, article.canonicalGivenUrl]
      : [article.url, article.givenUrl];
    // Sorted, so two articles that share both URLs cannot wait for each other.
    return [...new Set(keys.filter((key) => key !== undefined))].sort();
  }

  private retryTransient<A>(
    account: Account,
    work: () => Effect.Effect<A, AdapterError>,
    options?: {
      maxRetries?: number;
      shouldCancel?: () => boolean;
      treat404AfterUnknownAsSuccess?: () => A;
    },
  ): Effect.Effect<A, AdapterError> {
    return Effect.gen({ self: this }, function* () {
      const { baseDelayMs, maxDelayMs } = this.retryConfig;
      const maxRetries = options?.maxRetries ?? this.retryConfig.maxRetries;
      let hadUnknownOutcome = false;
      for (let attempt = 0; ; attempt++) {
        yield* storageHealthy;
        const result = yield* Effect.result(work());
        if (result._tag === "Success") return result.success;
        const error = result.failure;
        if (error instanceof FatalStorageFailure) return yield* Effect.fail(error);
        if (error.mutation?.remoteOutcome === "unknown") hadUnknownOutcome = true;
        if (
          options?.treat404AfterUnknownAsSuccess &&
          hadUnknownOutcome &&
          error instanceof HttpFailure &&
          error.status === 404
        ) {
          reportRemoteOutcome("delete", "succeeded");
          return options.treat404AfterUnknownAsSuccess();
        }
        const canRetry =
          (!hadUnknownOutcome ||
            (!!options?.treat404AfterUnknownAsSuccess &&
              account.settings.backend !== "raindrop" &&
              account.settings.backend !== "linkwarden")) &&
          !(error instanceof RateLimitFailure) &&
          attempt < maxRetries &&
          !account.retired &&
          !options?.shouldCancel?.() &&
          isTransientError(error);
        if (!canRetry) return yield* Effect.fail(error);
        const delayMs = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        logger.warn(
          `Transient failure on attempt ${attempt + 1}, retrying in ${delayMs}ms:`,
          error,
        );
        yield* Effect.sleep(delayMs);
      }
    });
  }

  private durableBackoffMs(attempts: number): number {
    const exp = Math.max(0, attempts - 1);
    return Math.min(
      this.retryConfig.outboxMaxDelayMs,
      this.retryConfig.outboxBaseDelayMs * 2 ** exp,
    );
  }

  private loadOutbox(account: Account): Effect.Effect<Map<string, PendingSaveEntry>, LocalError> {
    return Effect.gen(function* () {
      yield* storageHealthy;
      if (account.outbox) return account.outbox;
      const result = yield* localRead("read pending saves", [account.keys.pendingSaves]);
      account.outbox ??= parseStoredOutbox(result[account.keys.pendingSaves]);
      return account.outbox;
    });
  }

  private runRemoteSaveEntry(
    account: Account,
    entry: PendingSaveEntry,
    pending: PendingOptimisticSave,
    options?: { maxRetries?: number; onNeedsAttention?: (error: Error) => void },
  ): Effect.Effect<void, never> {
    const optimisticId = entry.optimisticId;
    return this.withRemoteLocks(
      account,
      this.remoteLockKeys(account, entry.article),
      Effect.gen({ self: this }, function* () {
        // While this save waited for a delete of the same page, a sync may have found the page
        // still on the server and settled the save.
        const settled = !(yield* this.loadOutbox(account)).has(optimisticId);
        if (account.retired || pending.cancelledByDelete || settled) {
          account.optimisticSaves.delete(optimisticId);
          return;
        }
        const remoteResult = yield* Effect.result(
          this.retryTransient(
            account,
            () =>
              Effect.gen({ self: this }, function* () {
                if (account.retired || pending.cancelledByDelete) {
                  return undefined;
                }
                const api = yield* this.adapter(account);
                if (account.retired || pending.cancelledByDelete) {
                  return undefined;
                }
                const base =
                  account.settings.backend === "bookmarks" &&
                  (entry.reconcileFirst || entry.attempts > 0)
                    ? { ...entry.saving, bookmarkFolderId: entry.saving.bookmarkFolderId ?? null }
                    : entry.saving;
                const content = backendAcceptsContentUpload(account.settings.backend)
                  ? yield* this.findSaveContent([
                      entry.saving.url,
                      ...articleContentUrls(entry.article),
                    ])
                  : undefined;
                return yield* api.saveArticle(content ? { ...base, content } : base);
              }),
            {
              maxRetries: options?.maxRetries ?? this.retryConfig.maxRetries,
              shouldCancel: () => pending.cancelledByDelete,
            },
          ),
        );

        if (account.retired) return;

        if (remoteResult._tag === "Success") {
          const savedArticle = remoteResult.success;
          if (!savedArticle) return; // Cancelled before submission.
          reportRemoteOutcome("save", "succeeded");
          if (!backendKeepsLocalContent(account.settings.backend)) {
            yield* this.forgetContent([entry.saving.url, ...articleContentUrls(entry.article)]);
          }

          if (pending.cancelledByDelete) {
            if (savedArticle.reused) return;
            // User deleted this optimistic item while remote save was in flight: delete the real ID remotely.
            const cleanupResult = yield* Effect.result(
              this.retryTransient(
                account,
                () =>
                  Effect.gen({ self: this }, function* () {
                    const api = yield* this.adapter(account);
                    yield* api.deleteArticle(savedArticle.id);
                  }),
                {
                  maxRetries: this.retryConfig.deleteMaxRetries,
                  treat404AfterUnknownAsSuccess: () => undefined,
                },
              ),
            );
            if (cleanupResult._tag === "Failure" && !account.retired) {
              const err = cleanupResult.failure;
              if (err instanceof FatalStorageFailure) return;
              const restored = yield* this.canonicalizeSavedArticle(
                savedArticle,
                entry.saving.url,
                entry.article.canonicalUrl,
              ).pipe(Effect.orElseSucceed(() => savedArticle));
              yield* this.commit(account, undefined, { type: "save", article: restored }).pipe(
                Effect.catch((commitError) =>
                  Effect.sync(() =>
                    logger.error("Rollback restore after cancelled save failed:", commitError),
                  ),
                ),
              );
              this.emitChange({ type: "rollbackDelete", article: restored, error: err });
              options?.onNeedsAttention?.(err);
            }
            return;
          }

          const saved = yield* this.canonicalizeSavedArticle(
            savedArticle,
            entry.saving.url,
            entry.article.canonicalUrl,
          ).pipe(
            Effect.catch((err) => {
              logger.error("Failed canonicalizing saved article:", err);
              return Effect.fail(err);
            }),
          );
          yield* this.commit(
            account,
            ["succeeded", "save"],
            (articles) =>
              Effect.sync(() => {
                const savedIdStr = String(saved.id);
                const withoutDuplicate = articles.filter(
                  (a) => String(a.id) !== savedIdStr || String(a.id) === optimisticId,
                );
                const idx = withoutDuplicate.findIndex((a) => String(a.id) === optimisticId);
                if (idx >= 0) {
                  const next = [...withoutDuplicate];
                  next[idx] = saved;
                  return next;
                }
                return [saved, ...withoutDuplicate];
              }),
            undefined,
            (outbox) => outbox.delete(optimisticId),
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (account.reconciledIds.size >= 500) {
                  const oldest = account.reconciledIds.keys().next().value;
                  if (oldest !== undefined) account.reconciledIds.delete(oldest);
                }
                account.reconciledIds.set(optimisticId, saved.id);
                if (account.sync.running) {
                  account.pending.push({ type: "delete", id: optimisticId });
                  account.pending.push({ type: "save", article: saved });
                }
                this.emitChange({ type: "reconciledSave", optimisticId, article: saved });
              }),
            ),
            Effect.catch((commitError) =>
              Effect.sync(() => logger.error("Reconcile save commit failed:", commitError)),
            ),
          );
          // The user removed the page while the commit waited or ran.
          if (pending.cancelledByDelete && !savedArticle.reused && !account.retired)
            yield* this.deleteFromAccount(account, saved.id, options?.onNeedsAttention);
          return;
        }

        // Save could not sync remotely right now: NEVER drop the saved article!
        // Keep it persisted locally in both articles and the durable outbox for future sync.
        const error = remoteResult.failure;
        if (error instanceof FatalStorageFailure || pending.cancelledByDelete) return;
        const transient = error instanceof RateLimitFailure || isTransientError(error);
        const attempts = entry.attempts + 1;
        const nextRetryAt = transient
          ? Date.now() +
            Math.max(
              this.durableBackoffMs(attempts),
              error instanceof RateLimitFailure ? error.retryAfterMs : 0,
            )
          : 0;
        const updatedEntry: PendingSaveEntry = {
          ...entry,
          attempts,
          nextRetryAt,
          reconcileFirst: error.mutation?.remoteOutcome === "unknown",
          lastError: error.message,
          needsAttention: !transient,
        };
        logger.warn(
          transient
            ? `Save deferred to durable outbox for long-term retry (attempt ${attempts}):`
            : "Save kept locally; remote sync needs attention:",
          error,
        );
        yield* this.commit(
          account,
          undefined,
          (articles) => Effect.succeed(articles),
          undefined,
          (outbox) => {
            if (!outbox.has(optimisticId)) return false;
            outbox.set(optimisticId, updatedEntry);
            return true;
          },
        ).pipe(
          Effect.catch((commitError) =>
            Effect.sync(() => logger.error("Failed persisting deferred save outbox:", commitError)),
          ),
        );
        this.emitChange({
          type: "saveDeferred",
          optimisticId,
          article: entry.article,
          error,
          needsAttention: !transient,
        });
        if (!transient) {
          options?.onNeedsAttention?.(error);
        }
      }).pipe(
        Effect.catch((error) =>
          Effect.sync(() => logger.error("Optimistic save background work failed:", error)),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            account.optimisticSaves.delete(optimisticId);
          }),
        ),
      ),
    );
  }

  private forkAccountMutation(
    account: Account,
    label: string,
    effect: Effect.Effect<void, never>,
  ): Effect.Effect<Fiber.Fiber<void, never>> {
    return Effect.gen(function* () {
      const fiber = yield* forkDetachLogged(label, effect);
      account.inFlightMutations.add(fiber);
      const shutdown = storageShutdownSignal();
      const stop = () => fiber.interruptUnsafe();
      shutdown.addEventListener("abort", stop, { once: true });
      if (shutdown.aborted) stop();
      fiber.addObserver(() => {
        shutdown.removeEventListener("abort", stop);
        account.inFlightMutations.delete(fiber);
      });
      return fiber;
    });
  }

  private canonicalizeSavedArticle(
    savedArticle: Article,
    originalUrl: string,
    knownCanonicalUrl?: string,
  ): Effect.Effect<Article, FatalStorageFailure> {
    return Effect.gen(function* () {
      const baseCanonical = knownCanonicalUrl ?? (yield* canonical(originalUrl));
      const savedCanonicalUrl =
        savedArticle.url === originalUrl || savedArticle.url === baseCanonical
          ? baseCanonical
          : yield* canonical(savedArticle.url);
      const savedCanonicalGivenUrl = savedArticle.givenUrl
        ? savedArticle.givenUrl === originalUrl || savedArticle.givenUrl === baseCanonical
          ? baseCanonical
          : yield* canonical(savedArticle.givenUrl)
        : undefined;
      return {
        ...savedArticle,
        canonicalUrl: savedCanonicalUrl,
        ...(savedCanonicalGivenUrl && savedCanonicalGivenUrl !== savedCanonicalUrl
          ? { canonicalGivenUrl: savedCanonicalGivenUrl }
          : {}),
      };
    });
  }

  /**
   * Optimistic write-through save: commits to local cache and durable outbox immediately and
   * returns, then saves remotely in the background with retries. Reconciles the server ID on
   * success; if remote sync fails, keeps the article persisted locally and retries over time
   * instead of losing the saved URL.
   */
  private readonly saveAdmissions = Semaphore.makeUnsafe(1);

  saveArticleOptimistic(article: SavingArticle, onNeedsAttention?: (error: Error) => void) {
    return Semaphore.withPermit(this.saveAdmissions, this.admitSave(article, onNeedsAttention));
  }

  private readonly admitSave = Effect.fn("repository.saveOptimistic")(function* (
    this: ArticlesRepository,
    article: SavingArticle,
    onNeedsAttention?: (error: Error) => void,
  ): Effect.fn.Return<OptimisticSaveResult, LocalError> {
    const account = yield* this.active();
    const { existing, canonicalUrl: precomputedCanonical } = yield* this.findSavedInAccount(
      account,
      article.url,
    ).pipe(
      Effect.catchTag("BrowserFailure", (error) => {
        logger.warn("Skipping pre-save duplicate check because local cache read failed:", error);
        return Effect.succeed({ existing: undefined, canonicalUrl: undefined });
      }),
    );
    if (existing) {
      logger.debug("Article already saved in cache, skipping remote save:", article.url);
      return { article: existing, optimistic: false, done: Effect.void };
    }
    const needsCanonicalNow =
      account.settings.normalizeOnSave || account.settings.normalizeOnCompare;
    const canonicalUrl = needsCanonicalNow
      ? (precomputedCanonical ?? (yield* canonical(article.url)))
      : undefined;
    if (
      !account.settings.normalizeOnCompare &&
      account.settings.normalizeOnSave &&
      canonicalUrl &&
      canonicalUrl !== article.url &&
      account.articles &&
      account.articles.length > 0
    ) {
      const existingNormalized = this.getRawIndex(account, account.articles).get(canonicalUrl);
      if (existingNormalized) {
        logger.debug(
          "Normalized article already saved in cache, skipping remote save:",
          canonicalUrl,
        );
        return { article: existingNormalized, optimistic: false, done: Effect.void };
      }
    }

    const urlToSave = account.settings.normalizeOnSave && canonicalUrl ? canonicalUrl : article.url;
    const optimisticId = nextOptimisticId();
    const now = Date.now();
    const optimisticArticle: Article = {
      id: optimisticId,
      title: article.title.trim() || urlToSave,
      url: urlToSave,
      ...(canonicalUrl ? { canonicalUrl } : {}),
      created_at: new Date(now).toISOString(),
    };
    const saving: SavingArticle = {
      url: urlToSave,
      title: article.title,
      ...(article.resolveFinalUrl !== undefined
        ? { resolveFinalUrl: article.resolveFinalUrl }
        : {}),
    };
    if (account.settings.backend === "bookmarks") {
      const stored = yield* localRead("read pending bookmark destination", [
        "pouchBookmarkFolderId",
      ]);
      if (typeof stored.pouchBookmarkFolderId === "string")
        saving.bookmarkFolderId = stored.pouchBookmarkFolderId;
    }
    const outboxEntry: PendingSaveEntry = {
      optimisticId,
      article: optimisticArticle,
      saving,
      createdAt: now,
      attempts: 0,
      nextRetryAt: now,
    };
    const pending: PendingOptimisticSave = {
      optimisticId,
      article: optimisticArticle,
      cancelledByDelete: false,
    };
    account.optimisticSaves.set(optimisticId, pending);

    // Captured article content lives in IndexedDB, not the outbox: it is far too
    // large for storage.local and must survive retries and restarts. The body is
    // stored once; the URL variants a saved article can be found by become small
    // alias records, so no orphan copies survive deletion.
    if (article.content) {
      yield* this.storeCapturedContent(
        account,
        [urlToSave, ...(canonicalUrl ? [canonicalUrl] : [])],
        article.content,
      );
    }

    // Atomic write-through commit of both articles and durable outbox BEFORE remote submission.
    yield* this.commit(
      account,
      ["failed", "save"],
      { type: "save", article: optimisticArticle },
      undefined,
      (outbox) => {
        outbox.set(optimisticId, outboxEntry);
        return true;
      },
    ).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          account.optimisticSaves.delete(optimisticId);
        }),
      ),
    );
    // The commit wrote nothing if the account was replaced meanwhile, so the page is not saved.
    if (account.retired) {
      account.optimisticSaves.delete(optimisticId);
      return yield* Effect.fail(new ConfigurationFailure("repository.save"));
    }
    this.emitChange({ type: "optimisticSave", article: optimisticArticle });

    const backgroundWork = this.runRemoteSaveEntry(account, outboxEntry, pending, {
      onNeedsAttention,
    });
    const fiber = yield* this.forkAccountMutation(account, "Optimistic save", backgroundWork);
    return {
      article: optimisticArticle,
      optimistic: true,
      done: Fiber.await(fiber).pipe(Effect.asVoid),
    };
  });

  /**
   * Optimistic write-through delete: removes from local cache immediately and returns, then
   * deletes remotely in the background with short retries. Gives up quickly and restores the
   * snapshotted article (`rollbackDelete`) if remote deletion fails.
   */
  deleteArticleOptimistic(id: number | string, onFailure?: (error: Error) => void) {
    return this.active().pipe(
      Effect.flatMap((account) => this.deleteFromAccount(account, id, onFailure)),
    );
  }

  private readonly deleteFromAccount = Effect.fn("repository.deleteOptimistic")(function* (
    this: ArticlesRepository,
    account: Account,
    rawId: number | string,
    onFailure?: (error: Error) => void,
  ): Effect.fn.Return<OptimisticDeleteResult, LocalError> {
    const id = account.reconciledIds.get(String(rawId)) ?? rawId;
    const idStr = String(id);
    // Content captured after this instant belongs to a later re-save, not this delete.
    const deletedAt = new Date().toISOString();
    const keepRule = { notAfter: deletedAt };

    // Case 1: Deleting an in-flight optimistic save (still submitting remotely).
    const pendingSave = account.optimisticSaves.get(idStr);
    if (pendingSave) {
      pendingSave.cancelledByDelete = true;
      yield* this.commit(
        account,
        ["failed", "delete"],
        { type: "delete", id: idStr },
        undefined,
        (outbox) => outbox.delete(idStr),
      );
      this.emitChange({ type: "optimisticDelete", id: idStr, article: pendingSave.article });
      yield* this.forgetContent(articleContentUrls(pendingSave.article), keepRule);
      return { success: true as const, id, optimistic: true, done: Effect.void };
    }

    // Case 2: Deleting a locally persisted, unsynced outbox entry (never confirmed on server).
    const outbox = yield* this.loadOutbox(account);
    const queuedSave = outbox.get(idStr);
    if (queuedSave) {
      yield* this.commit(
        account,
        ["failed", "delete"],
        { type: "delete", id: idStr },
        undefined,
        (nextOutbox) => nextOutbox.delete(idStr),
      );
      this.emitChange({ type: "optimisticDelete", id: idStr, article: queuedSave.article });
      yield* this.forgetContent(
        [queuedSave.saving.url, ...articleContentUrls(queuedSave.article)],
        keepRule,
      );
      return { success: true as const, id, optimistic: true, done: Effect.void };
    }

    // Case 3: Already being optimistically deleted.
    if (account.optimisticDeletes.has(idStr)) {
      return { success: true as const, id, optimistic: false, done: Effect.void };
    }

    const currentArticles = yield* this.articles(account);
    const existingIndex = currentArticles.findIndex((a) => String(a.id) === idStr);
    const existingArticle = existingIndex >= 0 ? currentArticles[existingIndex] : undefined;

    if (existingArticle) {
      account.optimisticDeletes.set(idStr, {
        id: idStr,
        snapshot: existingArticle,
        index: existingIndex,
      });
    }

    // Write-through local commit BEFORE sending the remote mutation.
    yield* this.commit(account, ["failed", "delete"], { type: "delete", id }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          account.optimisticDeletes.delete(idStr);
        }),
      ),
    );
    this.emitChange({ type: "optimisticDelete", id, article: existingArticle });

    const backgroundWork = this.withRemoteLocks(
      account,
      existingArticle ? this.remoteLockKeys(account, existingArticle) : [idStr],
      Effect.gen({ self: this }, function* () {
        if (account.retired) {
          account.optimisticDeletes.delete(idStr);
          return;
        }
        const remoteResult = yield* Effect.result(
          this.retryTransient(
            account,
            () =>
              Effect.gen({ self: this }, function* () {
                const api = yield* this.adapter(account);
                yield* api.deleteArticle(id);
              }),
            {
              maxRetries: this.retryConfig.deleteMaxRetries,
              treat404AfterUnknownAsSuccess: () => undefined,
            },
          ),
        );

        account.optimisticDeletes.delete(idStr);
        if (account.retired) return;

        if (remoteResult._tag === "Success") {
          reportRemoteOutcome("delete", "succeeded");
          yield* this.forgetContent(articleContentUrls(existingArticle), keepRule);
          if (account.sync.running) {
            account.pending.push({ type: "delete", id });
          }
          return;
        }

        // Definitive remote failure after short retries: undo the optimistic delete.
        const error = remoteResult.failure;
        if (error instanceof FatalStorageFailure) return;
        if (
          (error.mutation?.remoteOutcome === "unknown" || error instanceof ProviderFailure) &&
          (account.settings.backend === "raindrop" || account.settings.backend === "linkwarden")
        ) {
          // A second Raindrop DELETE empties Trash, and Linkwarden rejects a link that is already
          // gone like one the user may not delete. Read back the state instead.
          if (account.sync.running)
            yield* Effect.result(account.sync.join(() => this.syncAccount(account)));
          if (account.retired) return;
          const verified = yield* Effect.result(
            account.sync.join(() => this.syncAccount(account, { mode: "overwrite" })),
          );
          if (
            verified._tag === "Success" &&
            verified.success.syncResult.mode === "overwrite" &&
            !verified.success.items.some((a) => String(a.id) === idStr)
          ) {
            yield* this.forgetContent(articleContentUrls(existingArticle), keepRule);
            return;
          }
        }
        logger.warn("Remote delete failed after retries, rolling back optimistic removal:", error);
        if (existingArticle) {
          yield* this.commit(account, undefined, (articles) =>
            Effect.sync(() => {
              if (articles.some((a) => String(a.id) === idStr || a.url === existingArticle.url)) {
                return articles;
              }
              const next = [...articles];
              next.splice(Math.min(existingIndex, next.length), 0, existingArticle);
              return next;
            }),
          ).pipe(
            Effect.catch((commitError) =>
              Effect.sync(() => logger.error("Delete rollback commit failed:", commitError)),
            ),
          );
          this.emitChange({ type: "rollbackDelete", article: existingArticle, error });
        }
        onFailure?.(error);
      }),
    );

    const fiber = yield* this.forkAccountMutation(account, "Optimistic delete", backgroundWork);
    return {
      success: true as const,
      id,
      optimistic: true,
      done: Fiber.await(fiber).pipe(Effect.asVoid),
    };
  });

  readonly saveArticle = Effect.fn("repository.save")(function* (
    this: ArticlesRepository,
    article: SavingArticle,
  ) {
    const account = yield* this.active();
    const { existing, canonicalUrl: precomputedCanonical } = yield* this.findSavedInAccount(
      account,
      article.url,
    ).pipe(
      Effect.catchTag("BrowserFailure", (error) => {
        logger.warn("Skipping pre-save duplicate check because local cache read failed:", error);
        return Effect.succeed({ existing: undefined, canonicalUrl: undefined });
      }),
    );
    if (existing) {
      logger.debug("Article already saved in cache, skipping remote save:", article.url);
      return existing;
    }
    const canonicalUrl = precomputedCanonical ?? (yield* canonical(article.url));
    if (
      !account.settings.normalizeOnCompare &&
      account.settings.normalizeOnSave &&
      canonicalUrl !== article.url &&
      account.articles &&
      account.articles.length > 0
    ) {
      const existingNormalized = this.getRawIndex(account, account.articles).get(canonicalUrl);
      if (existingNormalized) {
        logger.debug(
          "Normalized article already saved in cache, skipping remote save:",
          canonicalUrl,
        );
        return existingNormalized;
      }
    }
    const api = yield* this.adapter(account);
    const urlToSave = account.settings.normalizeOnSave ? canonicalUrl : article.url;
    const contentKeys = [urlToSave, canonicalUrl];
    if (article.content) {
      yield* this.storeCapturedContent(account, contentKeys, article.content);
    }
    const content = backendAcceptsContentUpload(account.settings.backend)
      ? yield* this.findSaveContent(contentKeys)
      : undefined;
    // Browser mutations cannot be cancelled after submission; commit and bookkeeping must finish together.
    return yield* Effect.gen({ self: this }, function* () {
      const savedArticle = yield* api.saveArticle({
        url: urlToSave,
        title: article.title,
        ...(article.resolveFinalUrl !== undefined
          ? { resolveFinalUrl: article.resolveFinalUrl }
          : {}),
        ...(content ? { content } : {}),
      });
      reportRemoteOutcome("save", "succeeded");
      if (!backendKeepsLocalContent(account.settings.backend)) {
        yield* this.forgetContent(contentKeys);
      }
      const savedCanonicalUrl =
        savedArticle.url === article.url || savedArticle.url === canonicalUrl
          ? canonicalUrl
          : yield* canonical(savedArticle.url);
      const savedCanonicalGivenUrl = savedArticle.givenUrl
        ? savedArticle.givenUrl === article.url || savedArticle.givenUrl === canonicalUrl
          ? canonicalUrl
          : yield* canonical(savedArticle.givenUrl)
        : undefined;
      const saved: Article = {
        ...savedArticle,
        canonicalUrl: savedCanonicalUrl,
        ...(savedCanonicalGivenUrl && savedCanonicalGivenUrl !== savedCanonicalUrl
          ? { canonicalGivenUrl: savedCanonicalGivenUrl }
          : {}),
      };
      yield* this.commit(account, ["succeeded", "save"], { type: "save", article: saved });
      return saved;
    }).pipe(Effect.uninterruptible);
  });
  readonly deleteArticle = Effect.fn("repository.delete")(function* (
    this: ArticlesRepository,
    id: number | string,
  ) {
    const account = yield* this.active();
    const api = yield* this.adapter(account);
    const doomed = account.articles?.find((a) => String(a.id) === String(id));
    const deletedAt = new Date().toISOString();
    return yield* Effect.gen({ self: this }, function* () {
      yield* api.deleteArticle(id);
      reportRemoteOutcome("delete", "succeeded");
      yield* this.forgetContent(articleContentUrls(doomed), { notAfter: deletedAt });
      yield* this.commit(account, ["succeeded", "delete"], { type: "delete", id });
      return { success: true, id };
    }).pipe(Effect.uninterruptible);
  });
  /** Concurrent callers share one fetch and its committed result or failure. */
  readonly syncWithAPI = Effect.fn("repository.sync")(function* (
    this: ArticlesRepository,
    options?: SyncOptions,
  ) {
    const account = yield* this.active();
    return yield* account.sync.join(() => this.syncAccount(account, options));
  });
  readonly testConnection = Effect.gen({ self: this }, function* () {
    const api = yield* this.adapter(yield* this.active());
    yield* storageHealthy;
    return yield* api.testConnection;
  });

  readonly getAllArticles: Effect.Effect<Article[], LocalError> = Effect.gen(
    { self: this },
    function* () {
      return yield* this.articles(yield* this.active());
    },
  );

  private articles(account: Account): Effect.Effect<Article[], LocalError> {
    return Effect.gen(function* () {
      yield* storageHealthy;
      if (account.articles) return account.articles;
      const { keys } = account;
      const result = yield* localRead("read local articles", [keys.articles, keys.articleChanges]);
      // A commit may have published while this read was pending; it is newer.
      if (!account.articles) {
        const loaded = loadStoredArticles(result[keys.articles], result[keys.articleChanges]);
        account.articles = loaded.articles;
        account.changes = loaded.changes;
      }
      return account.articles;
    });
  }

  /**
   * Serializes one local change: reads the committed articles, persists the change (and any
   * durable outbox update in one atomic local write), then publishes it.
   */
  private commit(
    account: Account,
    remote: Remote | undefined,
    change: Mutation | ((articles: Article[]) => Effect.Effect<Article[], LocalError>),
    after?: Effect.Effect<void, FatalStorageFailure>,
    outboxChange?: (outbox: Map<string, PendingSaveEntry>) => boolean,
  ): Effect.Effect<void, LocalError> {
    const [outcome, operation] = remote ?? [undefined, undefined];
    const work = Effect.gen({ self: this }, function* () {
      // A retired account's late work must not reach storage the next account may share.
      if (account.retired) return;
      yield* storageHealthyAfter(outcome, operation);
      const articles = yield* this.articles(account);
      const next =
        typeof change === "function"
          ? yield* change(articles)
          : yield* this.apply(account, articles, change);
      const articlesChanged = !articlesEqual(articles, next);
      let nextOutbox: Map<string, PendingSaveEntry> | undefined;
      let outboxChanged = false;
      if (outboxChange) {
        const currentOutbox = yield* this.loadOutbox(account);
        nextOutbox = new Map(currentOutbox);
        outboxChanged = outboxChange(nextOutbox);
      }
      if (articlesChanged || outboxChanged) {
        const payload: Record<string, unknown> = {};
        // A crash can strand a local removal before the remote delete completes.
        // On restart verify the server snapshot rather than replaying a destructive request.
        if (
          typeof change !== "function" &&
          change.type === "delete" &&
          account.optimisticDeletes.has(String(change.id))
        )
          payload[account.keys.verifyDeletes] = true;
        let nextChanges: ArticleChanges | undefined;
        if (articlesChanged) {
          nextChanges = account.changes && appendChange(account.changes, articles, next);
          if (!nextChanges) {
            nextChanges = emptyChanges(next);
            payload[account.keys.articles] = next;
          }
          payload[account.keys.articleChanges] = nextChanges;
        }
        if (outboxChanged && nextOutbox) {
          payload[account.keys.pendingSaves] = Array.from(nextOutbox.values());
        }
        payload[POPUP_PREVIEW_KEY] = popupPreview(
          account,
          next,
          nextOutbox ?? (yield* this.loadOutbox(account)),
        );
        yield* storagePromise(() => setLocal("persist articles", payload, outcome, operation));
        yield* storageHealthyAfter(outcome, operation);
        if (nextChanges) account.changes = nextChanges;
        if (articlesChanged) {
          this.publishArticles(
            account,
            articles,
            next,
            typeof change === "function" ? undefined : change,
          );
        }
        if (outboxChanged && nextOutbox) {
          account.outbox = nextOutbox;
        }
      }
      if (typeof change !== "function" && account.sync.running) account.pending.push(change);
      if (after) yield* after;
    });
    return Semaphore.withPermit(this.commits, work).pipe(Effect.uninterruptible);
  }

  private publishArticles(
    account: Account,
    prev: Article[],
    next: Article[],
    mutation?: Mutation,
  ): void {
    account.articles = next;
    if (!mutation) return;
    if (
      mutation.type === "save" &&
      next.length === prev.length + 1 &&
      next[0] === mutation.article
    ) {
      const added = mutation.article;
      if (account.rawIndex && account.rawIndex.articles === prev) {
        const byUrl = account.rawIndex.byUrl;
        if (!byUrl.has(added.url)) byUrl.set(added.url, added);
        if (added.givenUrl && !byUrl.has(added.givenUrl)) byUrl.set(added.givenUrl, added);
        account.rawIndex = { articles: next, byUrl };
      }
      if (account.sortedIndex && account.sortedIndex.articles === prev) {
        const prevSorted = account.sortedIndex.sorted;
        if (prevSorted.length === 0 || added.created_at >= prevSorted[0].created_at) {
          const prevHaystacks = account.sortedIndex.searchHaystacks;
          account.sortedIndex = {
            articles: next,
            sorted: [added, ...prevSorted],
            ...(prevHaystacks
              ? {
                  searchHaystacks: [
                    `${added.title || ""}\0${added.url || ""}\0${added.givenUrl || ""}`.toLowerCase(),
                    ...prevHaystacks,
                  ],
                }
              : {}),
          };
        }
      }
      return;
    }
    if (mutation.type === "delete" && next.length === prev.length - 1) {
      const target = String(mutation.id);
      if (account.rawIndex && account.rawIndex.articles === prev) {
        const byUrl = account.rawIndex.byUrl;
        for (const [k, v] of byUrl) {
          if (String(v.id) === target) byUrl.delete(k);
        }
        account.rawIndex = { articles: next, byUrl };
      }
      if (account.sortedIndex && account.sortedIndex.articles === prev) {
        const prevSorted = account.sortedIndex.sorted;
        const idx = prevSorted.findIndex((a) => String(a.id) === target);
        if (idx >= 0) {
          const sorted = [...prevSorted.slice(0, idx), ...prevSorted.slice(idx + 1)];
          const prevHaystacks = account.sortedIndex.searchHaystacks;
          account.sortedIndex = {
            articles: next,
            sorted,
            ...(prevHaystacks
              ? {
                  searchHaystacks: [
                    ...prevHaystacks.slice(0, idx),
                    ...prevHaystacks.slice(idx + 1),
                  ],
                }
              : {}),
          };
        }
      }
    }
  }

  private apply(
    account: Account,
    articles: Article[],
    mutation: Mutation,
  ): Effect.Effect<Article[], FatalStorageFailure> {
    return Effect.gen({ self: this }, function* () {
      if (mutation.type === "delete") {
        // Ids are compared as strings: storage may hold entries written by versions that used the
        // other type, and bookmark ids are strings (GUIDs on Firefox, decimal strings on Chromium).
        const target = String(mutation.id);
        return articles.filter((a) => String(a.id) !== target);
      }
      if (articles.length === 0) {
        return [mutation.article];
      }
      if (!account.settings.normalizeOnCompare) {
        const existing =
          articles === account.articles
            ? this.getRawIndex(account, articles).get(mutation.article.url)
            : articles.find(
                (a) =>
                  !a.excludeFromReconciliation &&
                  (a.url === mutation.article.url || a.givenUrl === mutation.article.url),
              );
        if (existing) {
          if (
            String(existing.id) === String(mutation.article.id) &&
            mutation.article.givenUrl &&
            existing.givenUrl !== mutation.article.givenUrl
          ) {
            return articles.map((a) => (a === existing ? mutation.article : a));
          }
          logger.debug("Article already exists in cache, skipping add:", mutation.article.url);
          return articles;
        }
        return [mutation.article, ...articles];
      }
      let targetCanonicals = yield* this.resolveArticleCanonicals(mutation.article);
      let genAfterTarget = getCanonicalCacheGeneration();
      const byCanonical = yield* this.getCanonicalIndex(account, articles);
      if (getCanonicalCacheGeneration() !== genAfterTarget) {
        targetCanonicals = yield* this.resolveArticleCanonicals(mutation.article);
        genAfterTarget = getCanonicalCacheGeneration();
      }
      const existing = byCanonical.get(targetCanonicals.url);
      if (existing) {
        if (
          String(existing.id) === String(mutation.article.id) &&
          mutation.article.givenUrl &&
          existing.givenUrl !== mutation.article.givenUrl
        ) {
          this.getKnownCanonicals(account, genAfterTarget).set(mutation.article, targetCanonicals);
          return articles.map((a) => (a === existing ? mutation.article : a));
        }
        logger.debug("Article already exists in cache, skipping add:", mutation.article.url);
        return articles;
      }
      this.getKnownCanonicals(account, genAfterTarget).set(mutation.article, targetCanonicals);
      return [mutation.article, ...articles];
    });
  }

  private syncAccount(
    account: Account,
    options?: SyncOptions,
  ): Effect.Effect<Synced, AdapterError> {
    return Effect.gen({ self: this }, function* () {
      account.pending = [];
      const api = yield* this.adapter(account);
      const timestamps = yield* this.timestamps(account);
      const syncOptions: SyncOptions = {
        ...options,
        ...(timestamps.verifyDeletes ? { mode: "overwrite" as const } : {}),
        lastSyncTimestamp: timestamps.last ?? undefined,
        lastFullSyncTimestamp: timestamps.full ?? undefined,
        isBrowserIdle: options?.isBrowserIdle ?? (yield* Effect.promise(() => isBrowserIdle())),
        maxKnownNumericId: options?.maxKnownNumericId ?? timestamps.watermark,
      };
      logger.info("Starting cache sync with API", {
        providedMode: options?.mode,
        lastSync: timestamps.last,
        lastFullSync: timestamps.full ? new Date(timestamps.full).toISOString() : null,
        isBrowserIdle: syncOptions.isBrowserIdle,
        maxKnownNumericId: syncOptions.maxKnownNumericId,
      });

      const fetchStartedAt = new Date().toISOString();
      yield* storageHealthy;
      const syncResult = yield* api.sync(syncOptions);
      // Home alone cannot disprove a committed save that another client moved or archived.
      if (account.settings.backend === "instapaper" && syncResult.mode === "overwrite") {
        const queued = yield* this.loadOutbox(account);
        let earliest = Infinity;
        for (const entry of queued.values()) {
          if (entry.reconcileFirst) earliest = Math.min(earliest, entry.createdAt);
        }
        if (Number.isFinite(earliest)) {
          const clockOffset = syncResult.serverTime
            ? Date.parse(syncResult.serverTime) - Date.parse(fetchStartedAt)
            : 0;
          const changes = yield* api.sync({
            mode: "update",
            lastSyncTimestamp: new Date(earliest + clockOffset).toISOString(),
          });
          syncResult.outsideHome = changes.outsideHome;
        }
      }
      yield* storageHealthy;
      logger.debug(
        `Synced ${syncResult.articles.length} articles from API using ${syncResult.mode} mode`,
        { metadata: syncResult.metadata },
      );
      const fetchedWithGen = yield* Effect.forEach(syncResult.articles, (article) =>
        Effect.gen(function* () {
          const canonicalUrl = yield* canonical(article.url);
          const canonicalGivenUrl =
            article.givenUrl && article.givenUrl !== article.url
              ? yield* canonical(article.givenUrl)
              : undefined;
          const generation = getCanonicalCacheGeneration();
          const url = account.settings.normalizeOnSave ? canonicalUrl : article.url;
          const hasDistinctGivenUrl = Boolean(article.givenUrl && article.givenUrl !== url);
          const hasDistinctCanonicalGivenUrl = Boolean(
            canonicalGivenUrl && canonicalGivenUrl !== canonicalUrl,
          );
          const normalized: Article = {
            ...article,
            url,
            canonicalUrl,
            ...(hasDistinctCanonicalGivenUrl ? { canonicalGivenUrl } : {}),
          };
          if (!hasDistinctGivenUrl) delete normalized.givenUrl;
          if (!hasDistinctCanonicalGivenUrl) delete normalized.canonicalGivenUrl;
          const canonicals: KnownArticleCanonicals = hasDistinctCanonicalGivenUrl
            ? { url: canonicalUrl, givenUrl: canonicalGivenUrl }
            : { url: canonicalUrl };
          return { article: normalized, canonicals, generation };
        }),
      );
      const finalGeneration = getCanonicalCacheGeneration();
      const known = this.getKnownCanonicals(account, finalGeneration);
      const fetched = fetchedWithGen.map(({ article, canonicals, generation }) => {
        if (generation === finalGeneration) {
          known.set(article, canonicals);
        }
        return article;
      });

      const reconciledDuringSync: {
        optimisticId: string;
        article: Article;
        contentUrls: string[];
      }[] = [];
      const removedBySync: Article[] = [];
      yield* this.commit(
        account,
        ["succeeded", "sync"],
        (articles) =>
          Effect.gen({ self: this }, function* () {
            const currentOutbox = yield* this.loadOutbox(account);
            let next =
              syncResult.mode === "overwrite"
                ? fetched
                : merge(account.settings, articles, fetched, syncResult.deletedIds);
            // Mutations committed after the fetch started may be missing from the snapshot.
            if (account.pending.length > 0)
              logger.info(`Re-applying ${account.pending.length} pending operations after sync`);
            for (const mutation of account.pending)
              next = yield* this.apply(account, next, mutation);
            account.pending = [];
            // Preserve active in-flight optimistic deletions over the sync snapshot.
            if (account.optimisticDeletes.size > 0) {
              next = next.filter((a) => !account.optimisticDeletes.has(String(a.id)));
            }
            // Reconcile or preserve durable pending saves so sync never drops unsynced local saves.
            for (const entry of currentOutbox.values()) {
              const inFlight = account.optimisticSaves.get(entry.optimisticId);
              if (inFlight?.cancelledByDelete) continue;
              const moved =
                entry.reconcileFirst &&
                syncResult.outsideHome?.find((a) => a.url === entry.article.url);
              if (moved) {
                next = next.filter((a) => String(a.id) !== entry.optimisticId);
                reconciledDuringSync.push({
                  optimisticId: entry.optimisticId,
                  article: moved,
                  contentUrls: [
                    entry.saving.url,
                    ...articleContentUrls(entry.article),
                    ...articleContentUrls(moved),
                  ],
                });
                continue;
              }
              const match = next.find(
                (a) =>
                  (syncResult.bookmarkFolderId === undefined ||
                    entry.saving.bookmarkFolderId === syncResult.bookmarkFolderId) &&
                  !a.excludeFromReconciliation &&
                  (a.url === entry.article.url ||
                    a.givenUrl === entry.article.url ||
                    (entry.article.canonicalUrl !== undefined &&
                      (a.canonicalUrl === entry.article.canonicalUrl ||
                        a.canonicalGivenUrl === entry.article.canonicalUrl))),
              );
              if (match && !isOptimisticId(match.id)) {
                reconciledDuringSync.push({
                  optimisticId: entry.optimisticId,
                  article: match,
                  contentUrls: [
                    entry.saving.url,
                    ...articleContentUrls(entry.article),
                    ...articleContentUrls(match),
                  ],
                });
              } else {
                next = yield* this.apply(account, next, {
                  type: "save",
                  article: entry.article,
                });
              }
            }
            // An article counts as removed only when neither its id nor any of
            // its URL variants survive: reconciliation replaces optimistic ids
            // with real ones, and a changed id with the same URL is still the
            // same saved page whose capture stays useful.
            const nextIds = new Set(next.map((a) => String(a.id)));
            const nextUrls = new Set(next.flatMap((a) => articleContentUrls(a)));
            const reconciledOptimisticIds = new Set(
              reconciledDuringSync.map((r) => r.optimisticId),
            );
            for (const a of articles) {
              if (isOptimisticId(a.id) || reconciledOptimisticIds.has(String(a.id))) continue;
              if (nextIds.has(String(a.id))) continue;
              if (articleContentUrls(a).some((u) => nextUrls.has(u))) continue;
              removedBySync.push(a);
            }
            return next;
          }),
        this.storeTimestamps(account, {
          full: syncResult.mode === "overwrite" ? Date.parse(fetchStartedAt) : timestamps.full,
          last: syncResult.serverTime ?? fetchStartedAt,
          watermark:
            syncResult.mode === "overwrite"
              ? maxNumericIdOf(syncResult.articles)
              : Math.max(timestamps.watermark ?? 0, maxNumericIdOf(syncResult.articles) ?? 0) ||
                undefined,
        }),
        (outbox) => {
          let changed = false;
          for (const { optimisticId } of reconciledDuringSync) {
            if (outbox.delete(optimisticId)) changed = true;
          }
          return changed;
        },
      );
      for (const { optimisticId, article } of reconciledDuringSync) {
        account.reconciledIds.set(optimisticId, article.id);
        this.emitChange({ type: "reconciledSave", optimisticId, article });
      }
      // Outbox entries settled by the sync confirmed their remote save, so
      // upload-backend captures are no longer needed. Articles the sync
      // dropped lose their stored copy on every backend.
      if (!backendKeepsLocalContent(account.settings.backend)) {
        for (const { contentUrls } of reconciledDuringSync) {
          yield* this.forgetContent(contentUrls);
        }
      }
      for (const removed of removedBySync) {
        yield* this.forgetContent(articleContentUrls(removed));
      }
      const items = yield* this.articles(account);
      this.emitChange({ type: "synced", total: items.length });
      return { items, total: items.length, syncResult };
    }).pipe(
      Effect.tapError((error) =>
        Effect.sync(() => logger.error("Error syncing cache with API:", error)).pipe(
          Effect.andThen(this.recordSyncFailure(account, error)),
        ),
      ),
    );
  }

  /** Stored, so a restarted worker neither forgets a long outage nor reports the same one again. */
  private recordSyncFailure(account: Account, error: AdapterError): Effect.Effect<void> {
    if (error instanceof FatalStorageFailure) return Effect.void;
    const work = Effect.gen({ self: this }, function* () {
      if (account.retired) return;
      const timestamps = yield* this.timestamps(account);
      const previous = timestamps.failure;
      const needsUser =
        error instanceof ConfigurationFailure ||
        error instanceof CredentialsFailure ||
        error instanceof PermissionFailure;
      if (previous?.message === error.message && previous.needsUser === needsUser) return;
      const failure = {
        message: error.message,
        needsUser,
        since: previous?.since ?? Date.now(),
      };
      yield* storagePromise(() =>
        setLocal("persist sync failure", { [account.keys.syncFailure]: failure }),
      );
      account.timestamps = { ...timestamps, failure };
      if (needsUser && !previous?.needsUser) this.emitChange({ type: "syncBlocked", error });
    });
    return Semaphore.withPermit(this.commits, work).pipe(
      Effect.uninterruptible,
      Effect.catch((storageError) =>
        Effect.sync(() => logger.warn("Failed to record the sync failure:", storageError)),
      ),
    );
  }

  /** True until this account's list has synced, and while its last sync failed. */
  readonly needsSync: Effect.Effect<boolean, LocalError> = Effect.gen({ self: this }, function* () {
    const { failure, last } = yield* this.timestamps(yield* this.active());
    return last === null || failure !== undefined;
  });

  /** Why the article list is empty or out of date, if the user should know. */
  readonly getSyncProblem: Effect.Effect<string | undefined, LocalError> = Effect.gen(
    { self: this },
    function* () {
      const { failure, last } = yield* this.timestamps(yield* this.active());
      if (!failure) return undefined;
      const neverSynced = last === null;
      return failure.needsUser || neverSynced || Date.now() - failure.since > SYNC_OUTAGE_MS
        ? failure.message
        : undefined;
    },
  );

  private getRawIndex(account: Account, articles: Article[]): Map<string, Article> {
    if (account.rawIndex && account.rawIndex.articles === articles) {
      return account.rawIndex.byUrl;
    }
    const byUrl = new Map<string, Article>();
    for (const article of articles) {
      if (!article.excludeFromReconciliation && !byUrl.has(article.url)) {
        byUrl.set(article.url, article);
      }
    }
    for (const article of articles) {
      if (!article.excludeFromReconciliation && article.givenUrl && !byUrl.has(article.givenUrl)) {
        byUrl.set(article.givenUrl, article);
      }
    }
    if (articles === account.articles) {
      account.rawIndex = { articles, byUrl };
    }
    return byUrl;
  }

  private getKnownCanonicals(
    account: Account,
    generation: number,
  ): WeakMap<Article, KnownArticleCanonicals> {
    if (!account.knownCanonicals || account.knownCanonicals.generation !== generation) {
      account.knownCanonicals = { generation, byArticle: new WeakMap() };
    }
    return account.knownCanonicals.byArticle;
  }

  private resolveArticleCanonicals(
    article: Article,
    known?: WeakMap<Article, KnownArticleCanonicals>,
    buildGen?: number,
  ): Effect.Effect<KnownArticleCanonicals, FatalStorageFailure> {
    return Effect.gen(function* () {
      const cached = known?.get(article);
      if (cached !== undefined) return cached;
      const url = yield* canonical(article.url);
      const givenUrl =
        article.givenUrl && article.givenUrl !== article.url
          ? yield* canonical(article.givenUrl)
          : undefined;
      const entry: KnownArticleCanonicals =
        givenUrl && givenUrl !== url ? { url, givenUrl } : { url };
      if (known && buildGen !== undefined && getCanonicalCacheGeneration() === buildGen) {
        known.set(article, entry);
      }
      return entry;
    });
  }

  private getCanonicalIndex(
    account: Account,
    articles: Article[],
  ): Effect.Effect<Map<string, Article>, FatalStorageFailure> {
    return Effect.gen({ self: this }, function* () {
      const currentGen = getCanonicalCacheGeneration();
      if (
        account.canonicalIndex &&
        account.canonicalIndex.articles === articles &&
        account.canonicalIndex.generation === currentGen
      ) {
        return account.canonicalIndex.byCanonical;
      }

      // Retry once if a concurrent filter-list refresh bumps the generation mid-build.
      for (let attempt = 0; attempt < 2; attempt++) {
        const buildGen = getCanonicalCacheGeneration();
        const known = this.getKnownCanonicals(account, buildGen);
        const byCanonical = new Map<string, Article>();
        const resolved: { article: Article; canonicals: KnownArticleCanonicals }[] = [];

        for (const article of articles) {
          if (article.excludeFromReconciliation) continue;
          const canonicals = yield* this.resolveArticleCanonicals(article, known, buildGen);
          resolved.push({ article, canonicals });
          if (!byCanonical.has(canonicals.url)) {
            byCanonical.set(canonicals.url, article);
          }
        }
        for (const { article, canonicals } of resolved) {
          if (canonicals.givenUrl && !byCanonical.has(canonicals.givenUrl)) {
            byCanonical.set(canonicals.givenUrl, article);
          }
        }

        if (getCanonicalCacheGeneration() === buildGen) {
          if (articles === account.articles) {
            account.canonicalIndex = { articles, generation: buildGen, byCanonical };
          }
          return byCanonical;
        }
      }

      const byCanonical = new Map<string, Article>();
      const resolved: { article: Article; canonicals: KnownArticleCanonicals }[] = [];
      for (const article of articles) {
        const canonicals = yield* this.resolveArticleCanonicals(article);
        resolved.push({ article, canonicals });
        if (!byCanonical.has(canonicals.url)) {
          byCanonical.set(canonicals.url, article);
        }
      }
      for (const { article, canonicals } of resolved) {
        if (canonicals.givenUrl && !byCanonical.has(canonicals.givenUrl)) {
          byCanonical.set(canonicals.givenUrl, article);
        }
      }
      return byCanonical;
    });
  }

  private storeCapturedContent(
    account: Account,
    urls: readonly string[],
    content: ArticleContent,
  ): Effect.Effect<void> {
    if (account.retired || !backendNeedsContentCapture(account.settings.backend))
      return Effect.void;
    return Effect.promise(() => putStoredContent(urls, content).catch(() => {}));
  }

  private findSaveContent(
    urls: readonly (string | undefined)[],
  ): Effect.Effect<ArticleContent | undefined> {
    const candidates = urls.filter((u): u is string => typeof u === "string" && u.length > 0);
    if (candidates.length === 0) return Effect.succeed(undefined);
    return Effect.promise(() => findStoredContent(candidates).catch(() => undefined));
  }

  private forgetContent(
    urls: readonly (string | undefined)[],
    options?: { notAfter?: string },
  ): Effect.Effect<void> {
    const candidates = urls.filter((u): u is string => typeof u === "string" && u.length > 0);
    if (candidates.length === 0) return Effect.void;
    return Effect.promise(() => deleteStoredContent(candidates, options).catch(() => {}));
  }

  private findSavedInAccount(
    account: Account,
    url: string,
  ): Effect.Effect<{ existing: Article | undefined; canonicalUrl?: string }, LocalError> {
    return Effect.gen({ self: this }, function* () {
      const articles = yield* this.articles(account);
      if (articles.length === 0) return { existing: undefined };
      if (!account.settings.normalizeOnCompare) {
        return { existing: this.getRawIndex(account, articles).get(url) };
      }
      let targetCanonical = yield* canonical(url);
      const genAfterTarget = getCanonicalCacheGeneration();
      const byCanonical = yield* this.getCanonicalIndex(account, articles);
      if (getCanonicalCacheGeneration() !== genAfterTarget) {
        targetCanonical = yield* canonical(url);
      }
      return { existing: byCanonical.get(targetCanonical), canonicalUrl: targetCanonical };
    });
  }

  readonly findSaved = Effect.fn("repository.findSaved")(function* (
    this: ArticlesRepository,
    url: string,
  ) {
    const account = yield* this.active();
    return (yield* this.findSavedInAccount(account, url)).existing;
  });

  private getSortedIndex(account: Account, articles: Article[]): SortedIndex {
    if (account.sortedIndex && account.sortedIndex.articles === articles) {
      return account.sortedIndex;
    }
    const sorted = [...articles].sort((a, b) => {
      if (b.created_at > a.created_at) return 1;
      if (b.created_at < a.created_at) return -1;
      return 0;
    });
    const index: SortedIndex = { articles, sorted };
    if (articles === account.articles) {
      account.sortedIndex = index;
    }
    return index;
  }

  private filterSortedBySearch(index: SortedIndex, search?: string): Article[] {
    if (!search) {
      return index.sorted;
    }
    const searchTerm = search.toLowerCase().trim();
    if (!searchTerm) return index.sorted;
    const searchWords = searchTerm.split(/\s+/);
    let haystacks = index.searchHaystacks;
    if (!haystacks) {
      haystacks = index.sorted.map((a) =>
        `${a.title || ""}\0${a.url || ""}\0${a.givenUrl || ""}`.toLowerCase(),
      );
      index.searchHaystacks = haystacks;
    }
    const result: Article[] = [];
    for (let i = 0; i < index.sorted.length; i++) {
      const haystack = haystacks[i];
      let matched = true;
      for (const word of searchWords) {
        if (!haystack.includes(word)) {
          matched = false;
          break;
        }
      }
      if (matched) result.push(index.sorted[i]);
    }
    return result;
  }

  readonly getAllSortedArticles: Effect.Effect<Article[], LocalError> = Effect.gen(
    { self: this },
    function* () {
      const account = yield* this.active();
      const articles = yield* this.articles(account);
      return this.getSortedIndex(account, articles).sorted;
    },
  );

  readonly getRecentArticles = Effect.fn("repository.recent")(function* (
    this: ArticlesRepository,
    page: number = 1,
    perPage: number = 30,
    search?: string,
  ) {
    const account = yield* this.active();
    const raw = yield* this.articles(account);
    const index = this.getSortedIndex(account, raw);
    const articles = this.filterSortedBySearch(index, search);
    const articlesNumber = articles.length;
    const pages = Math.ceil(articlesNumber / perPage);
    // Clamp page into [1, pages]; an empty result set has no pages, so report page 1
    const safePage = pages === 0 ? 1 : Math.min(Math.max(1, page), pages);
    const start = (safePage - 1) * perPage;
    const end = start + perPage;
    return {
      items: articles.slice(start, end),
      page: safePage,
      pages,
      total: articlesNumber,
    };
  });

  private timestamps(
    account: Account,
  ): Effect.Effect<NonNullable<Account["timestamps"]>, LocalError> {
    return Effect.gen(function* () {
      if (account.timestamps) return account.timestamps;
      const { keys } = account;
      const result = yield* localRead("read sync metadata", [
        keys.watermark,
        keys.verifyDeletes,
        keys.lastFullSyncTimestamp,
        keys.lastSyncTimestamp,
        keys.syncFailure,
      ]);
      account.timestamps ??= {
        watermark: result[keys.watermark] as number | undefined,
        verifyDeletes: result[keys.verifyDeletes] === true,
        full: (result[keys.lastFullSyncTimestamp] as number | undefined) || null,
        last: (result[keys.lastSyncTimestamp] as string | undefined) || null,
        failure: (result[keys.syncFailure] as SyncFailure | null | undefined) ?? undefined,
      };
      return account.timestamps;
    });
  }

  private storeTimestamps(
    account: Account,
    timestamps: NonNullable<Account["timestamps"]>,
  ): Effect.Effect<void, FatalStorageFailure> {
    return storagePromise(() =>
      setLocal(
        "persist sync timestamps",
        {
          [account.keys.watermark]: timestamps.watermark ?? null,
          [account.keys.verifyDeletes]: account.optimisticDeletes.size > 0,
          [account.keys.lastFullSyncTimestamp]: timestamps.full,
          [account.keys.lastSyncTimestamp]: timestamps.last,
          ...(account.timestamps?.failure ? { [account.keys.syncFailure]: null } : {}),
        },
        "succeeded",
        "sync",
      ),
    ).pipe(
      Effect.andThen(storageHealthy),
      Effect.tap(() => Effect.sync(() => (account.timestamps = timestamps))),
    );
  }
}

function articlesEqual(a: readonly Article[], b: readonly Article[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!sameArticle(a[i], b[i])) return false;
  }
  return true;
}

function maxNumericIdOf(articles: readonly Article[]): number | undefined {
  let max: number | undefined;
  for (const article of articles) {
    let numeric: number | undefined;
    if (typeof article.id === "number") {
      numeric = article.id;
    } else if (/^\d+$/.test(article.id)) {
      numeric = Number(article.id);
    }
    if (numeric !== undefined && Number.isSafeInteger(numeric) && numeric > 0) {
      if (max === undefined || numeric > max) max = numeric;
    }
  }
  return max;
}

function merge(
  settings: Settings,
  existingArticles: Article[],
  newArticles: Article[],
  deletedIds?: readonly (number | string)[],
): Article[] {
  const deleted = deletedIds && deletedIds.length > 0 ? new Set(deletedIds.map(String)) : undefined;
  const compareKeyOf = (article: Article): string =>
    settings.normalizeOnCompare ? article.canonicalUrl || article.url : article.url;
  const existingMap = new Map<string, Article>();
  const existingCanonicalMap = new Map<string, Article>();

  for (const article of existingArticles) {
    const id = String(article.id);
    if (deleted?.has(id)) continue;
    const compareKey = compareKeyOf(article);
    const existingByCanonical = existingCanonicalMap.get(compareKey);
    if (existingByCanonical && String(existingByCanonical.id) !== id) {
      existingMap.delete(String(existingByCanonical.id));
    }
    existingMap.set(id, article);
    existingCanonicalMap.set(compareKey, article);
  }

  for (const newArticle of newArticles) {
    const newId = String(newArticle.id);
    const compareKey = compareKeyOf(newArticle);

    const existingById = existingMap.get(newId);
    if (existingById) {
      const oldCompareKey = compareKeyOf(existingById);
      if (
        oldCompareKey !== compareKey &&
        existingCanonicalMap.get(oldCompareKey) === existingById
      ) {
        existingCanonicalMap.delete(oldCompareKey);
      }
    }

    const existingByCanonical = existingCanonicalMap.get(compareKey);
    if (existingByCanonical && String(existingByCanonical.id) !== newId) {
      existingMap.delete(String(existingByCanonical.id));
    }

    existingMap.set(newId, newArticle);
    existingCanonicalMap.set(compareKey, newArticle);
  }

  return Array.from(existingMap.values());
}

function pendingStatuses(
  outbox: ReadonlyMap<string, PendingSaveEntry>,
): Record<string, PendingSaveStatus> {
  const statuses: Record<string, PendingSaveStatus> = {};
  for (const [id, entry] of outbox) {
    statuses[id] = {
      needsAttention: entry.needsAttention === true,
      ...(entry.lastError ? { lastError: entry.lastError } : {}),
    };
  }
  return statuses;
}

function popupPreview(
  account: Account,
  articles: readonly Article[],
  outbox: ReadonlyMap<string, PendingSaveEntry>,
): PopupPreview {
  const newest = newestArticles(articles);
  const statuses = pendingStatuses(outbox);
  const pendingSaves: PopupPreview["pendingSaves"] = {};
  for (const article of newest) {
    const status = statuses[String(article.id)];
    if (status) pendingSaves[String(article.id)] = status;
  }
  return { account: account.keys.articles, articles: newest, total: articles.length, pendingSaves };
}

function parseStoredOutbox(raw: unknown): Map<string, PendingSaveEntry> {
  const outbox = new Map<string, PendingSaveEntry>();
  if (!Array.isArray(raw)) return outbox;
  for (const item of raw) {
    if (
      typeof item === "object" &&
      item !== null &&
      "optimisticId" in item &&
      typeof item.optimisticId === "string" &&
      "article" in item &&
      typeof item.article === "object" &&
      item.article !== null &&
      "saving" in item &&
      typeof item.saving === "object" &&
      item.saving !== null
    ) {
      const entry = item as PendingSaveEntry;
      outbox.set(entry.optimisticId, { ...entry, reconcileFirst: true });
    }
  }
  return outbox;
}

async function isBrowserIdle(): Promise<boolean> {
  try {
    const state = await browser.idle.queryState(300);
    logger.debug("Browser idle state:", { state, isIdle: state === "idle" });
    return state === "idle";
  } catch (error) {
    logger.debug("Could not check browser idle state:", error);
    // If idle API is not available, assume not idle
    return false;
  }
}
