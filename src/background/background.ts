import { Effect, Exit, Schedule, Semaphore } from "effect";
import {
  parseRuntimeMessage,
  errorResponse,
  invalidRequest,
  InvalidRequest,
} from "./runtime-message";
import {
  BrowserFailure,
  ConfigurationFailure,
  PermissionFailure,
  forkDetachLogged,
  localRead,
  runOperation,
  storageHealthy,
  storagePromise,
} from "./api/effect-adapter";
import {
  FatalStorageError,
  browserReportedReason,
  checkStorageOnStartup,
  getStorageDiagnostic,
  onFatalStorage,
  safeCause,
} from "../utils/fatal-storage";
import {
  IS_CHROMIUM,
  type PageStateMessage,
  QUICK_ACTIONS_ID,
  type QuickActionMessage,
} from "../utils/chromium";
import { refreshFilterLists } from "../utils/filter-list-manager";
import { logger } from "../utils/logger";
import { getMissingOrigins, messageForOrigins } from "../utils/backend-permissions";
import {
  DEFAULT_SETTINGS,
  InvalidSettingsError,
  getSettings,
  saveSettings,
  type Settings,
} from "../utils/settings";
import { clearCanonicalUrlCache, initializeUrlCanonizer } from "../utils/url-helpers";
import { POPUP_PREVIEW_KEY } from "../utils/popup-preview";
import {
  ArticlesRepository,
  getAccountIdentity,
  getAccountStorageKeys,
} from "./articles-repository";
import { extractArticleContent } from "./content-extract";
import { backendKeepsLocalContent, backendNeedsContentCapture } from "../utils/content-policy";
import {
  getStoredContentOwner,
  setStoredContentOwner,
  listStoredContentKeys,
} from "../utils/content-store";
import { TOKEN_CHECK_ALARM_NAME, TokenManager, tokenManager } from "./token-manager";
import { handleKindle, isKindlePage, popupKindleId } from "./kindle";
import { kindleSentMessage, KINDLE_UNKNOWN } from "../utils/kindle";

/**
 * Validates a URL string. Returns true if valid, false otherwise.
 */
function isValidUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sanitizes search input by trimming and removing control characters.
 */
function sanitizeSearch(search: string): string {
  // Trim whitespace
  let sanitized = search.trim();
  // Remove control characters (except tab, newline, carriage return)
  // eslint-disable-next-line no-control-regex -- sanitizing input, not creating control characters
  sanitized = sanitized.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
  return sanitized;
}

interface OnClickData {
  menuItemId: string | number;
  linkUrl?: string;
}
interface Tab {
  id?: number;
  url?: string;
  title?: string;
  active?: boolean;
  windowId?: number;
}
const REFRESH_INTERVAL = 30;
const FLUSH_PENDING_SAVES_ALARM = "flush-pending-saves";
const FLUSH_PENDING_SAVES_INTERVAL_MINUTES = 2;
const KEPT_LOCALLY = "sync saved article (kept locally)";

const browserFailure = (operation: string, error: unknown) =>
  browserReportedReason(error)
    ? new BrowserFailure(operation, "rejected", safeCause(error))
    : new BrowserFailure(operation, "unavailable");

/** A browser API call; its rejection is an operational failure of that call. */
const browserCall = <A>(operation: string, call: () => Promise<A>) =>
  Effect.tryPromise({ try: call, catch: (error) => browserFailure(operation, error) });

/**
 * The boundary of every listener: runs its Effect, then logs and optionally presents the
 * classified failure (operational, fatal storage, interruption or defect).
 */
function run<A, E extends Error>(
  label: string,
  effect: Effect.Effect<A, E>,
  present?: (error: Error) => void,
): Promise<A | undefined> {
  return runOperation(effect).catch((error: unknown) => {
    logger.error(`${label} failed:`, error);
    present?.(error instanceof Error ? error : new Error(String(error)));
    return undefined;
  });
}

// The worker owns one repository: an account change retires the old account's work.
const articlesRepository = new ArticlesRepository();
const settingsSaveLock = Semaphore.makeUnsafe(1);
const SETTINGS_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));
let initializedSettings: Settings | undefined;
let writingSettings: Settings | undefined;

const readSettings = Effect.tryPromise({
  try: () => getSettings(),
  catch: (error) =>
    error instanceof InvalidSettingsError
      ? new ConfigurationFailure("read settings")
      : browserFailure("read settings", error),
});

function settingsEqual(a: Settings, b: Settings): boolean {
  return (
    a.backend === b.backend &&
    a.logLevel === b.logLevel &&
    a.normalizeOnSave === b.normalizeOnSave &&
    a.normalizeOnCompare === b.normalizeOnCompare &&
    getAccountIdentity(a) === getAccountIdentity(b)
  );
}

// Filter lists may download, so requests don't wait for them; initialize does.
const urlCanonizer = Effect.runSync(
  Effect.cached(
    storagePromise(initializeUrlCanonizer).pipe(
      Effect.catchTag("FatalStorageFailure", (error) =>
        Effect.sync(() => logger.error("URL initialization failed:", error)),
      ),
    ),
  ),
);
const ensurePendingSavesAlarm = () => {
  if (getStorageDiagnostic() || typeof browser.alarms?.create !== "function") return;
  void Promise.resolve(
    browser.alarms.create(FLUSH_PENDING_SAVES_ALARM, {
      periodInMinutes: FLUSH_PENDING_SAVES_INTERVAL_MINUTES,
    }),
  ).catch((error) => logger.warn("Failed to schedule pending saves retry alarm:", error));
};

const clearPendingSavesAlarm = () => {
  if (typeof browser.alarms?.clear !== "function") return;
  void Promise.resolve(browser.alarms.clear(FLUSH_PENDING_SAVES_ALARM)).catch(() => {});
};

const flushPendingSavesWithRepository = (
  repository: ArticlesRepository,
  options?: {
    force?: boolean;
    includeNeedsAttention?: boolean;
  },
) =>
  Effect.gen(function* () {
    const { needsRetryAlarm } = yield* repository.flushPendingSaves({
      ...options,
      onNeedsAttention: (error) => {
        void notifyRollbackIfPopupClosed(KEPT_LOCALLY, error);
      },
    });
    if (needsRetryAlarm) {
      ensurePendingSavesAlarm();
    } else {
      clearPendingSavesAlarm();
    }
  }).pipe(
    Effect.catch((error) => Effect.sync(() => logger.warn("Pending saves flush failed:", error))),
  );

// What every start of the background needs, also each time Chromium's service worker wakes up:
// a fresh worker checks storage and reloads tokens before any other work.
const startup = Effect.runSync(
  Effect.cachedWithTTL(
    Effect.gen(function* () {
      const prefetch = Effect.gen(function* () {
        const settings = yield* readSettings.pipe(
          Effect.catch((error) => {
            logger.warn("Failed to read settings during startup:", error);
            return Effect.void;
          }),
        );
        const accountKeys = settings ? getAccountStorageKeys(settings) : undefined;
        const localKeys = accountKeys
          ? [
              tokenManager.storageKey,
              accountKeys.articles,
              accountKeys.articleChanges,
              accountKeys.pendingSaves,
              POPUP_PREVIEW_KEY,
            ]
          : [tokenManager.storageKey];
        const localData = yield* localRead("prefetch startup state", localKeys).pipe(
          Effect.catchTags({
            BrowserFailure: (error) => {
              logger.error("Failed to prefetch startup local state:", error);
              return Effect.succeed<Record<string, unknown>>({});
            },
            FatalStorageFailure: () => Effect.succeed<Record<string, unknown>>({}),
          }),
        );
        return { settings, accountKeys, localData };
      });
      const [, prefetched] = yield* Effect.all([storagePromise(checkStorageOnStartup), prefetch], {
        concurrency: "unbounded",
      });
      yield* storageHealthy;
      let hasQueuedSaves = false;
      let seededArticles = false;
      if (prefetched.settings) {
        logger.setLevel(prefetched.settings.logLevel);
        if (!initializedSettings) {
          initializeRepository(prefetched.settings);
          if (prefetched.accountKeys && prefetched.accountKeys.articles in prefetched.localData) {
            articlesRepository.seedArticles(
              prefetched.settings,
              prefetched.localData[prefetched.accountKeys.articles],
              prefetched.localData[prefetched.accountKeys.articleChanges],
            );
            seededArticles = true;
          }
          // The same read returned the articles, so a missing pendingSaves key means none.
          if (
            prefetched.accountKeys &&
            (seededArticles || prefetched.accountKeys.pendingSaves in prefetched.localData)
          ) {
            const rawPending = prefetched.localData[prefetched.accountKeys.pendingSaves];
            articlesRepository.seedPendingSaves(prefetched.settings, rawPending);
            hasQueuedSaves = Array.isArray(rawPending) && rawPending.length > 0;
          }
        }
      }
      tokenManager.applyLoadedTokens(prefetched.localData[tokenManager.storageKey]);
      yield* forkDetachLogged("Clear legacy token alarm", tokenManager.clearLegacyAlarm);
      yield* forkDetachLogged("URL initialization", urlCanonizer);
      // A preview without articles can be another account's, left by a switch the worker didn't
      // finish: replace it, or the popup keeps drawing that account's first page.
      if (seededArticles || POPUP_PREVIEW_KEY in prefetched.localData) {
        yield* forkDetachLogged(
          "Refresh popup preview",
          articlesRepository.refreshPopupPreview(prefetched.localData[POPUP_PREVIEW_KEY]),
        );
      }
      if (hasQueuedSaves) {
        yield* forkDetachLogged(
          "Flush persisted pending saves",
          // Chromium restarts its worker every few minutes; only a real browser start skips backoff.
          flushPendingSavesWithRepository(articlesRepository, { force: !IS_CHROMIUM }),
        );
      }
      yield* storageHealthy;
      logger.info("Token manager initialized");
    }),
    (exit) => (Exit.isSuccess(exit) ? Infinity : 0),
  ),
);

const readStorageDiagnostic = startup.pipe(
  Effect.map(() => getStorageDiagnostic() ?? null),
  Effect.catchCause((cause) =>
    Effect.sync(() => {
      logger.error("Storage initialization failed:", cause);
      return getStorageDiagnostic() ?? { error: "Storage initialization failed" };
    }),
  ),
);

const getArticlesRepository = Effect.gen(function* () {
  yield* storageHealthy;
  yield* startup;
  yield* storageHealthy;
  if (!initializedSettings) {
    const settings = yield* readSettings;
    // saveSettings or storage.onChanged may have initialized it with newer settings meanwhile.
    if (!initializedSettings) {
      initializeRepository(settings);
    }
  }
  return articlesRepository;
});

const flushPendingSavesAndUpdateAlarm = (options?: {
  force?: boolean;
  includeNeedsAttention?: boolean;
}) =>
  Effect.gen(function* () {
    const repository = yield* getArticlesRepository;
    yield* flushPendingSavesWithRepository(repository, options);
  }).pipe(
    Effect.catch((error) => Effect.sync(() => logger.warn("Pending saves flush failed:", error))),
  );

const syncInBackground = (reason: string, onFailure?: (error: Error) => void) =>
  articlesRepository.syncWithAPI({ mode: "overwrite" }).pipe(
    Effect.tap((result) =>
      Effect.sync(() =>
        logger.info(`${reason} completed`, {
          mode: result.syncResult.mode,
          total: result.total,
          metadata: result.syncResult.metadata,
        }),
      ),
    ),
    Effect.catch((error) =>
      Effect.sync(() => {
        logger.warn(`${reason} failed:`, error);
        onFailure?.(error);
      }),
    ),
  );

function serverIdentity(backend: Settings["backend"], url: string) {
  const base = url.trim().replace(/\/+$/, "");
  if (backend === "linkace") return base.replace(/\/api\/v2$/i, "");
  if (backend === "linkwarden" || backend === "karakeep") return base.replace(/\/api\/v1$/, "");
  return base;
}

// Match credentialChange: Wallabag identifies users by server and username.
// Token-only services expose no user ID. Transfer their marker only on a
// confirmed rotation, so another account on the same server stays isolated.
function contentOwner(settings: Settings) {
  const { backend, apiConfig } = settings;
  if (backend === "wallabag")
    return JSON.stringify([backend, serverIdentity(backend, apiConfig.url), apiConfig.username]);
  if (backend === "karakeep" || backend === "linkace" || backend === "linkwarden") {
    return getAccountStorageKeys({
      ...settings,
      apiConfig: { url: serverIdentity(backend, apiConfig.url), token: apiConfig.token.trim() },
    }).articles;
  }
  return getAccountStorageKeys(settings).articles;
}

let ownerUpdate = Promise.resolve();
function initializeRepository(settings: Settings, transferFrom?: Settings) {
  articlesRepository.initialize(settings);
  initializedSettings = settings;
  const scope = contentOwner(settings);
  ownerUpdate = ownerUpdate
    .then(async () => {
      const owner = await getStoredContentOwner();
      if (owner === scope) return;
      const keepCopies = transferFrom && owner === contentOwner(transferFrom);
      await setStoredContentOwner(scope, { clear: !keepCopies });
    })
    .catch((error) => {
      logger.warn("Failed to scope stored article content:", error);
    });
}

function credentialChange(old: Settings, next: Settings) {
  if (old.backend !== next.backend) return "different";
  const a = old.apiConfig,
    b = next.apiConfig;
  if (
    "url" in a &&
    "url" in b &&
    serverIdentity(old.backend, a.url) !== serverIdentity(next.backend, b.url)
  )
    return "different";
  if (old.backend === "wallabag" && next.backend === "wallabag")
    return old.apiConfig.username && old.apiConfig.username === next.apiConfig.username
      ? "same"
      : "different";
  if ("token" in a && "token" in b && a.token?.trim() && a.token.trim() === b.token?.trim())
    return "same";
  if ("apiKey" in a && "apiKey" in b && a.apiKey.trim() && a.apiKey.trim() === b.apiKey.trim())
    return "same";
  return "unknown";
}

const saveSettingsMessage = Effect.fn("background.saveSettings")(function* (
  settings: Parameters<typeof saveSettings>[0],
  previousQueue?: string,
  sameAccount?: boolean,
) {
  return yield* Semaphore.withPermit(
    settingsSaveLock,
    Effect.gen(function* () {
      let repaired = false;
      const oldSettings =
        initializedSettings ??
        // Saving again is how the user repairs unreadable settings.
        (yield* readSettings.pipe(
          Effect.catchTag("ConfigurationFailure", () => {
            repaired = true;
            return Effect.succeed(DEFAULT_SETTINGS);
          }),
        ));
      const accountChanged = getAccountIdentity(oldSettings) !== getAccountIdentity(settings);
      const normalizationChanged =
        oldSettings.normalizeOnSave !== settings.normalizeOnSave ||
        oldSettings.normalizeOnCompare !== settings.normalizeOnCompare;
      yield* storageHealthy;
      const identity = credentialChange(oldSettings, settings);
      const queue = getAccountStorageKeys(oldSettings).pendingSaves;
      const confirmed = previousQueue === queue && sameAccount !== undefined;
      if (accountChanged && identity === "unknown" && !confirmed && initializedSettings) {
        const pending = yield* articlesRepository.getPendingSaveStatuses;
        if (Object.keys(pending).length) return { success: false, confirmQueue: queue };
        if (backendKeepsLocalContent(oldSettings.backend)) {
          const copies = yield* Effect.promise(() => listStoredContentKeys().catch(() => []));
          if (copies.length) return { success: false, confirmQueue: queue };
        }
      }
      const preserve =
        accountChanged &&
        (identity === "same" || (identity === "unknown" && confirmed && sameAccount));
      const change = Effect.sync(() => {
        writingSettings = settings;
      }).pipe(
        Effect.andThen(browserCall("save settings", () => saveSettings(settings))),
        Effect.andThen(storageHealthy),
        Effect.andThen(accountChanged ? tokenManager.clearToken(oldSettings.backend) : Effect.void),
        Effect.andThen(storageHealthy),
        Effect.tap(() =>
          Effect.sync(() => {
            // Retire a replaced account before cleanup: its late writes must not recreate removed keys.
            // The same account keeps its in-flight work and only takes the new settings.
            initializeRepository(settings, preserve ? oldSettings : undefined);
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            writingSettings = undefined;
          }),
        ),
      );
      yield* preserve
        ? articlesRepository.rotateCredentials(oldSettings, settings, change)
        : change;
      if (accountChanged) yield* articlesRepository.removeStaleKeys(settings);
      if (accountChanged || normalizationChanged) clearCanonicalUrlCache();
      logger.setLevel(settings.logLevel);
      yield* refreshActiveTabUi;
      if (accountChanged) {
        clearPendingSavesAlarm();
      }
      const needsSync =
        accountChanged || normalizationChanged || repaired || (yield* articlesRepository.needsSync);
      yield* forkDetachLogged(
        "Work after settings change",
        Effect.gen(function* () {
          if (needsSync)
            // The user has just entered these settings, so any failure is worth showing.
            yield* syncInBackground("Sync after settings change", (error) =>
              notifyError("sync your articles", error),
            );
          // The user may have fixed credentials or permissions: retry the pending saves. A flush
          // during the sync would skip them, and no later one retries those that need attention.
          if (!accountChanged || preserve)
            yield* flushPendingSavesAndUpdateAlarm({ force: true, includeNeedsAttention: true });
        }),
      );
      logger.info("Settings saved and API re-initialized.");
      return { success: true };
    }),
  );
});

const handleSyncSettingsChange = (changes: Record<string, browser.storage.StorageChange>) =>
  Semaphore.withPermit(
    settingsSaveLock,
    Effect.gen(function* () {
      yield* storageHealthy;
      // Unset if this change woke Chromium's worker: startup then already reads the new settings.
      const previous = initializedSettings;
      yield* startup;
      yield* storageHealthy;
      const settings = yield* readSettings.pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            // The user may have left this account, so save nothing more to it. The next request
            // reads the settings again.
            articlesRepository.retire();
            initializedSettings = undefined;
          }),
        ),
      );
      yield* storageHealthy;
      if (
        previous &&
        settingsEqual(previous, settings) &&
        // Startup can read a new account's settings before this event arrives.
        !(yield* articlesRepository.needsSync)
      )
        return;
      const accountChanged = previous
        ? getAccountIdentity(previous) !== getAccountIdentity(settings)
        : "backend" in changes || "apiConfig" in changes;
      const normalizationChanged = previous
        ? previous.normalizeOnSave !== settings.normalizeOnSave ||
          previous.normalizeOnCompare !== settings.normalizeOnCompare
        : "normalizeOnSave" in changes || "normalizeOnCompare" in changes;
      if (accountChanged) {
        const oldBackend =
          previous?.backend ??
          (typeof changes.backend?.oldValue === "string"
            ? changes.backend.oldValue
            : settings.backend);
        yield* tokenManager.clearToken(oldBackend);
      }
      yield* storageHealthy;
      const change = Effect.sync(() => {
        initializeRepository(settings);
      });
      if (accountChanged && previous && credentialChange(previous, settings) === "same") {
        yield* articlesRepository.rotateCredentials(previous, settings, change);
        yield* forkDetachLogged(
          "Retry after credential rotation",
          flushPendingSavesAndUpdateAlarm({ force: true }),
        );
      } else yield* change;
      if (accountChanged) yield* articlesRepository.removeStaleKeys(settings);
      if (accountChanged || normalizationChanged) clearCanonicalUrlCache();
      logger.setLevel(settings.logLevel);
      yield* refreshActiveTabUi;
      if (accountChanged || normalizationChanged || (yield* articlesRepository.needsSync)) {
        yield* forkDetachLogged(
          "Sync after synced settings change",
          syncInBackground("Sync after synced settings change").pipe(
            Effect.andThen(refreshActiveTabUi),
          ),
        );
      }
      logger.info("Applied out-of-band synced settings change.");
    }),
  );

/**
 * Reads the article body out of the live tab when the active backend can use it
 * (local storage or content upload). Extraction is best-effort: any failure
 * yields undefined and the save proceeds without content.
 */
const captureArticleContent = (tabId: number | undefined, url: string) =>
  Effect.gen(function* () {
    const settings = initializedSettings;
    if (tabId === undefined || !settings || !backendNeedsContentCapture(settings.backend)) {
      return undefined;
    }
    const ready = ownerUpdate;
    const capture = yield* extractArticleContent(tabId);
    if (!capture || capture.pageUrl.trim() !== url) return undefined;
    // On a fresh install the first save can finish extraction before the
    // owner's initial clear. Do not lose that copy or carry it across accounts.
    const owner = yield* Effect.promise(() => ready.then(getStoredContentOwner));
    return ready === ownerUpdate && owner === contentOwner(settings) ? capture.content : undefined;
  });

function localContentOwner() {
  const settings = initializedSettings;
  return settings && backendKeepsLocalContent(settings.backend)
    ? contentOwner(settings)
    : undefined;
}

const handleMessage = Effect.fn("background.message")(function* (
  rawMessage: unknown,
  sender: browser.runtime.MessageSender,
) {
  const message = yield* Effect.try({
    try: () => parseRuntimeMessage(rawMessage),
    catch: () => new InvalidRequest(),
  });
  if (message.type === "getStorageDiagnostic") return yield* readStorageDiagnostic;
  yield* storageHealthy;
  yield* startup;
  yield* storageHealthy;
  switch (message.type) {
    case "getKindleStatus":
    case "connectKindle":
    case "connectKindleScript":
    case "disconnectKindle":
    case "sendToKindle": {
      const sending = message.type === "sendToKindle";
      if (
        (!IS_CHROMIUM && message.type === "connectKindle") ||
        !isKindlePage(sender, sending ? "popup" : "options")
      )
        return invalidRequest("Invalid Kindle request");
      const reply = yield* storagePromise(() => handleKindle(message, localContentOwner));
      if (sending) {
        void notifyKindleIfClosed(
          reply.success
            ? kindleSentMessage(message.payload.omittedImages)
            : (reply.error ?? KINDLE_UNKNOWN),
        );
      }
      return reply;
    }
    case "saveSettings":
      return yield* saveSettingsMessage(
        message.payload.settings,
        message.payload.previousQueue,
        message.payload.sameAccount,
      );
    case "saveArticle": {
      const url = message.payload.url?.trim();
      const title = (message.payload.title || "").trim();
      if (!url) return invalidRequest("URL is required");
      if (!isValidUrl(url)) return invalidRequest("Invalid URL format");
      if (!isValidHttpUrl(url)) return invalidRequest("Only HTTP and HTTPS URLs can be saved");
      const repository = yield* getArticlesRepository;
      const tabs = yield* browserCall("query tabs", () =>
        browser.tabs.query({ active: true, currentWindow: true }),
      );
      // The capture must come from the page being saved, not whatever tab is active.
      const tab = tabs[0];
      const content =
        tab?.id !== undefined && tab.url?.trim() === url
          ? yield* captureArticleContent(tab.id, url)
          : undefined;
      const { article } = yield* repository.saveArticleOptimistic(
        { url, title, ...(content ? { content } : {}) },
        (error) => {
          void notifyRollbackIfPopupClosed(KEPT_LOCALLY, error);
        },
      );
      yield* refreshActiveTabUi;
      return article;
    }
    case "checkArticle": {
      const url = message.payload.url?.trim();
      if (!url || !isValidHttpUrl(url)) return undefined;
      const repository = yield* getArticlesRepository;
      return yield* repository.findSaved(url);
    }
    case "getArticles": {
      const { page, perPage, search } = message.payload;
      if (page !== undefined && (page < 1 || !Number.isInteger(page)))
        return invalidRequest("Invalid page number");
      if (perPage !== undefined && (perPage < 1 || perPage > 1000 || !Number.isInteger(perPage)))
        return invalidRequest("Invalid perPage value");
      const sanitizedSearch = search !== undefined ? sanitizeSearch(search) : undefined;
      if (search !== undefined && sanitizedSearch !== search) {
        logger.debug("Search term sanitized", { original: search, sanitized: sanitizedSearch });
      }
      const repository = yield* getArticlesRepository;
      logger.debug("Handling getArticles request:", { page, perPage });
      const articles = yield* repository.getRecentArticles(page, perPage, sanitizedSearch);
      logger.debug("Articles retrieved:", articles);
      return articles;
    }
    case "getPopupState": {
      const repository = yield* getArticlesRepository;
      const url = message.payload.url?.trim();
      const validUrl = url && isValidHttpUrl(url) ? url : undefined;
      // Only local backends expose an opaque owner key. Never send credentials
      // or identify the account from the potentially stale first-page preview.
      const epubOwner = localContentOwner();
      const updating = ownerUpdate;
      const [articles, savedArticle, pendingSaves, syncProblem, epubUrls, kindleId] =
        yield* Effect.all(
          [
            repository.getAllSortedArticles,
            validUrl ? repository.findSaved(validUrl) : Effect.void,
            repository.getPendingSaveStatuses,
            repository.getSyncProblem.pipe(Effect.orElseSucceed(() => undefined)),
            epubOwner
              ? Effect.promise(async () => {
                  await updating;
                  if ((await getStoredContentOwner()) !== epubOwner) return undefined;
                  return listStoredContentKeys();
                })
              : Effect.void,
            epubOwner && isKindlePage(sender, "popup")
              ? Effect.promise(() => popupKindleId(epubOwner))
              : Effect.void,
          ],
          { concurrency: "unbounded" },
        );
      return {
        diagnostic: getStorageDiagnostic() ?? null,
        articles,
        epubUrls: updating === ownerUpdate ? epubUrls : undefined,
        epubOwner: updating === ownerUpdate && epubUrls ? epubOwner : undefined,
        kindleId: updating === ownerUpdate && epubUrls ? kindleId : undefined,
        savedArticle,
        pendingSaves,
        syncProblem,
        normalizeOnCompare: initializedSettings?.normalizeOnCompare ?? false,
      };
    }
    case "deleteArticle": {
      const articleId = message.payload.articleId;
      const isValidId =
        typeof articleId === "number"
          ? articleId >= 0 && Number.isInteger(articleId)
          : articleId.length > 0;
      if (!isValidId)
        return invalidRequest("Article ID is required and must be a non-negative integer");
      const repository = yield* getArticlesRepository;
      const result = yield* repository.deleteArticleOptimistic(articleId, (error) => {
        void notifyRollbackIfPopupClosed("delete article", error);
      });
      yield* refreshActiveTabUi;
      return { success: result.success, id: result.id };
    }
    case "testConnection": {
      // Draft credentials get their own in-memory TokenManager so they never touch the active account's tokens.
      const testRepo = new ArticlesRepository(new TokenManager({ persist: false }));
      testRepo.initialize(message.payload.settings);
      return yield* testRepo.testConnection.pipe(
        Effect.as({ success: true }),
        Effect.catch((error) => Effect.succeed({ success: false, ...errorResponse(error) })),
      );
    }
  }
});

const BROADCAST_MESSAGE_TYPES = new Set([
  "cacheUpdated",
  "mutationRollback",
  "saveDeferred",
  "fatalStorage",
  "kindleDeliveryFinished",
]);

browser.runtime.onMessage.addListener(
  (
    rawMessage: unknown,
    sender: browser.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean | undefined => {
    if (
      typeof rawMessage === "object" &&
      rawMessage !== null &&
      "type" in rawMessage &&
      typeof rawMessage.type === "string" &&
      BROADCAST_MESSAGE_TYPES.has(rawMessage.type)
    ) {
      return undefined;
    }
    void runOperation(handleMessage(rawMessage, sender))
      .catch((error: unknown) => {
        logger.error("Error handling message:", error);
        return errorResponse(error);
      })
      .then((response) => {
        // A fatal stop reported anywhere replaces the response, even a late success.
        const fatal = getStorageDiagnostic();
        sendResponse(fatal ? errorResponse(new FatalStorageError(fatal)) : response);
      });
    return true;
  },
);
browser.contextMenus.onClicked.addListener((info: OnClickData, tab?: Tab) =>
  run(
    "Context menu",
    Effect.gen(function* () {
      if (info.menuItemId === "save-link" && info.linkUrl) {
        const linkUrl = info.linkUrl.trim();
        if (!isValidHttpUrl(linkUrl)) {
          logger.warn("Ignoring link with invalid URL:", info.linkUrl);
          return;
        }
        const repository = yield* getArticlesRepository;
        const { done } = yield* repository.saveArticleOptimistic(
          { url: linkUrl, title: "", resolveFinalUrl: true },
          (error) => notifyError("save link", error),
        );
        if (tab?.id !== undefined) {
          yield* updateUiForTab(tab.id);
        }
        // Keep the listener alive until remote retries settle (important for MV3 service workers).
        yield* done;
      } else if (info.menuItemId === "save-page" && tab) {
        yield* togglePageSave(tab);
      }
    }),
    (error) => notifyError(info.menuItemId === "save-page" ? "toggle page" : "save link", error),
  ),
);
// Chromium's service worker can't draw an SVG. A relative path would resolve under background/.
const NOTIFICATION_ICON = browser.runtime.getURL(
  IS_CHROMIUM ? "icons/icon-128.png" : "icons/icon.svg",
);
const ERROR_NOTIFICATION_ID = "pouch-error";
onFatalStorage((diagnostic) => {
  clearPendingSavesAlarm();
  void browser.notifications
    .create(ERROR_NOTIFICATION_ID, {
      type: "basic",
      iconUrl: NOTIFICATION_ICON,
      title: "Pouch stopped: local storage failed",
      message: diagnostic.error,
    })
    .catch((error) => logger.error("Storage notification failed:", error));
  void browser.runtime.sendMessage({ type: "fatalStorage", diagnostic }).catch(() => {});
  if (IS_CHROMIUM) {
    void browser.runtime
      .sendMessage(QUICK_ACTIONS_ID, { type: "fatalStorage", error: diagnostic.error })
      .catch(() => {});
  }
  void showFatalUi();
});
async function showFatalUi(): Promise<void> {
  await browser.contextMenus
    .update("save-page", { title: "Pouch stopped: local storage failed", enabled: false })
    .catch(() => {});
  await browser.contextMenus
    .update("save-link", { title: "Pouch stopped: local storage failed", enabled: false })
    .catch(() => {});
  if (IS_CHROMIUM) return;
  const tabs = await browser.tabs.query({}).catch(() => []);
  for (const tab of tabs) {
    if (tab.id === undefined) continue;
    const tabId = tab.id;
    await Promise.resolve()
      .then(() =>
        browser.pageAction.setIcon({
          tabId,
          path: browser.runtime.getURL("icons/icon.svg"),
        }),
      )
      .catch(() => {});
    await Promise.resolve()
      .then(() =>
        browser.pageAction.setTitle({
          tabId,
          title: "Pouch stopped: local storage failed",
        }),
      )
      .catch(() => {});
  }
}
function notifyError(operation: string, error: Error): void {
  void browser.notifications
    .create(ERROR_NOTIFICATION_ID, {
      type: "basic",
      iconUrl: NOTIFICATION_ICON,
      title: `Pouch — failed to ${operation}`,
      message: getStorageDiagnostic()?.error || error.message || "Unknown error",
    })
    .catch((notificationError) => logger.error("Error notification failed:", notificationError));
}
const notifyToggleFailure = (error: Error) => notifyError("toggle page", error);

let lastRollbackHandledByPopup: Promise<boolean> | undefined;

function broadcastRuntimeMessage(message: Record<string, unknown>): Promise<boolean> {
  if (typeof browser.runtime.sendMessage !== "function") return Promise.resolve(false);
  return browser.runtime.sendMessage(message).then(
    (response: unknown) =>
      typeof response === "object" &&
      response !== null &&
      "handled" in response &&
      response.handled === true,
    () => false,
  );
}

async function notifyRollbackIfPopupClosed(operation: string, error: Error): Promise<void> {
  const handled = await (lastRollbackHandledByPopup ?? Promise.resolve(false));
  if (!handled) notifyError(operation, error);
}

async function notifyKindleIfClosed(message: string): Promise<void> {
  if (await broadcastRuntimeMessage({ type: "kindleDeliveryFinished" })) return;
  await browser.notifications
    .create("pouch-kindle", {
      type: "basic",
      iconUrl: NOTIFICATION_ICON,
      title: "Pouch — Send to Kindle",
      message,
    })
    .catch(() => {});
}

const refreshTabsForRollback = (url: string) =>
  Effect.gen(function* () {
    const activeTabs = yield* browserCall("query tabs", () =>
      browser.tabs.query({ active: true, currentWindow: true }),
    ).pipe(Effect.orElseSucceed((): Tab[] => []));
    const seen = new Set<number>();
    const updates: Effect.Effect<void>[] = [];
    for (const tab of activeTabs) {
      if (tab.id !== undefined) {
        seen.add(tab.id);
        updates.push(updateUiForTab(tab.id, tab));
      }
    }
    for (const [tabId, cachedTab] of knownTabById) {
      if (!seen.has(tabId) && cachedTab.url?.trim() === url) {
        seen.add(tabId);
        updates.push(updateUiForTab(tabId, cachedTab));
      }
    }
    if (updates.length > 0) {
      yield* Effect.all(updates, { concurrency: "unbounded", discard: true });
    }
  });

articlesRepository.onCacheChange((event) => {
  if (getStorageDiagnostic()) return;
  if (event.type === "syncBlocked") {
    if (event.error instanceof PermissionFailure) void warnIfPermissionsMissing();
    else notifyError("sync your articles", event.error);
    return;
  }
  if (event.type === "saveDeferred") {
    if (!event.needsAttention) {
      ensurePendingSavesAlarm();
    }
    lastRollbackHandledByPopup = broadcastRuntimeMessage({
      type: "saveDeferred",
      optimisticId: event.optimisticId,
      needsAttention: event.needsAttention,
      ...errorResponse(event.error),
    });
    return;
  }
  if (event.type === "rollbackDelete") {
    void run("Rollback delete tab UI", refreshTabsForRollback(event.article.url));
    lastRollbackHandledByPopup = broadcastRuntimeMessage({
      type: "mutationRollback",
      operation: "delete",
      article: event.article,
      ...errorResponse(event.error),
    });
    return;
  }
  if (event.type === "reconciledSave") {
    void run(
      "Check pending saves alarm",
      articlesRepository.getPendingSaveStatuses.pipe(
        Effect.tap((statuses) =>
          Effect.sync(() => {
            if (!Object.values(statuses).some((s) => !s.needsAttention)) {
              clearPendingSavesAlarm();
            }
          }),
        ),
      ),
    );
  }
  void broadcastRuntimeMessage({ type: "cacheUpdated", event });
});
const PERMISSIONS_NOTIFICATION_ID = "pouch-permissions";
async function warnIfPermissionsMissing(): Promise<void> {
  if (getStorageDiagnostic()) return;
  let settings: Settings;
  try {
    settings = await getSettings();
  } catch (error) {
    logger.warn("Failed to read settings while checking permissions:", error);
    return;
  }
  const missing = await getMissingOrigins(settings);
  if (missing.length === 0) {
    return;
  }
  try {
    await browser.notifications.create(PERMISSIONS_NOTIFICATION_ID, {
      type: "basic",
      iconUrl: NOTIFICATION_ICON,
      title: "Pouch — permission needed",
      message: messageForOrigins(missing),
    });
  } catch (error) {
    logger.warn("Failed to create permission notification:", error);
  }
}
browser.permissions.onRemoved.addListener(() => {
  void warnIfPermissionsMissing();
});
browser.notifications.onClicked.addListener((notificationId) => {
  if (notificationId === PERMISSIONS_NOTIFICATION_ID || notificationId === ERROR_NOTIFICATION_ID) {
    void browser.runtime.openOptionsPage();
  }
});
const inFlightToggles = new Set<string>();
const clickDeadlines = new Map<string, number>();
/** A second toggle this soon is a double click; a later one undoes the first, even a slow one. */
const DOUBLE_CLICK_MS = 500;
const togglePageSave = (tab: Tab) =>
  Effect.gen(function* () {
    const url = tab.url?.trim();
    if (!url || !isValidHttpUrl(url)) {
      logger.warn("Ignoring page with invalid URL:", tab.url);
      return;
    }
    const keys = tab.id !== undefined ? [`tab:${tab.id}`, `url:${url}`] : [`url:${url}`];
    // Debounce at click time. Captures can finish in either order, even
    // after the first mutation has already released its lock.
    const clickedAt = Date.now();
    if (keys.some((key) => clickedAt < (clickDeadlines.get(key) ?? 0))) return;
    const deadline = clickedAt + DOUBLE_CLICK_MS;
    for (const key of keys) clickDeadlines.set(key, deadline);
    setTimeout(() => {
      for (const key of keys) {
        if (clickDeadlines.get(key) === deadline) clickDeadlines.delete(key);
      }
    }, DOUBLE_CLICK_MS);
    const repository = yield* getArticlesRepository;
    // Content extraction reads the live DOM and can wait on a still-loading
    // page, so it runs before the toggle lock: a second click must not sit
    // behind an in-flight capture. The locked section re-checks the saved
    // state, so a flip during capture just discards the extraction.
    const preExisting = yield* repository.findSaved(url);
    const earlyContent = preExisting ? undefined : yield* captureArticleContent(tab.id, url);
    const mutation = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        if (keys.some((key) => inFlightToggles.has(key))) {
          logger.debug("Ignoring concurrent toggle already in flight:", { tabId: tab.id, url });
          return false;
        }
        for (const key of keys) inFlightToggles.add(key);
        return true;
      }),
      (acquired) =>
        acquired
          ? Effect.gen(function* () {
              const existingArticle = yield* repository.findSaved(url);
              const nextSaved = !existingArticle;
              const mutationEffect = existingArticle
                ? Effect.gen(function* () {
                    logger.info("Article already saved, deleting:", existingArticle.id);
                    return yield* repository.deleteArticleOptimistic(
                      existingArticle.id,
                      notifyToggleFailure,
                    );
                  })
                : Effect.gen(function* () {
                    logger.info("Article not saved, saving:", {
                      url,
                      title: tab.title || "Untitled",
                    });
                    return yield* repository.saveArticleOptimistic(
                      {
                        url,
                        title: tab.title || "Untitled",
                        ...(earlyContent ? { content: earlyContent } : {}),
                      },
                      notifyToggleFailure,
                    );
                  });
              // Update tab UI optimistically in parallel with the local write-through commit.
              // Fatal storage failures automatically override the UI via onFatalStorage -> showFatalUi.
              // The UI goes first: storage.local.set serializes the whole article list synchronously,
              // and a message sent after it waits for that (~20 ms with 3000 articles).
              const [, mutationResult] = yield* Effect.all(
                [
                  tab.id !== undefined ? updateUiForTab(tab.id, tab, nextSaved) : Effect.void,
                  mutationEffect,
                ],
                { concurrency: "unbounded" },
              );
              return mutationResult;
            })
          : Effect.undefined,
      (acquired) =>
        acquired
          ? Effect.sync(() => {
              for (const key of keys) inFlightToggles.delete(key);
            })
          : Effect.void,
    );
    // Keep the MV3 worker alive until background remote retries settle.
    if (mutation) yield* mutation.done;
  });
if (IS_CHROMIUM) {
  browser.runtime.onMessageExternal.addListener(
    (
      message: QuickActionMessage,
      sender: browser.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | undefined => {
      if (sender.id !== QUICK_ACTIONS_ID) return undefined;
      // After shutdown the diagnostic is answered without the stopped runtime.
      const diagnostic = getStorageDiagnostic();
      if (message?.type === "getStorageDiagnostic") {
        void runOperation(readStorageDiagnostic)
          .catch(() => getStorageDiagnostic() ?? { error: "Storage initialization failed" })
          .then((result) => sendResponse(result));
        return true;
      }
      if (diagnostic) {
        void browser.runtime
          .sendMessage(QUICK_ACTIONS_ID, { type: "fatalStorage", error: diagnostic.error })
          .then(
            () => sendResponse(undefined),
            () => sendResponse(undefined),
          );
        return true;
      }
      void run(
        "Quick Actions",
        Effect.gen(function* () {
          if (message?.type === "togglePage") {
            const tab = yield* browserCall("read tab", () => browser.tabs.get(message.tabId));
            yield* togglePageSave(tab);
          } else if (message?.type === "refreshUi") {
            yield* refreshActiveTabUi;
          }
          return undefined;
        }),
        notifyToggleFailure,
      ).then(() => sendResponse(undefined));
      return true;
    },
  );
} else {
  browser.pageAction.onClicked.addListener((tab) => {
    void run("Page action", togglePageSave(tab), notifyToggleFailure);
  });
}
browser.commands.onCommand.addListener((command) =>
  run(
    "Command",
    Effect.gen(function* () {
      if (command !== "toggle-save-page") return;
      yield* storageHealthy;
      const tabs = yield* browserCall("query tabs", () =>
        browser.tabs.query({ active: true, currentWindow: true }),
      );
      if (tabs[0]) yield* togglePageSave(tabs[0]);
    }),
    notifyToggleFailure,
  ),
);
function getIconPath(isSaved: boolean): string {
  return browser.runtime.getURL(`icons/page-action-${isSaved ? "saved" : "unsaved"}.svg`);
}
const windowFocusCache = new Map<number, boolean>();
const isWindowFocused = (windowId?: number): Effect.Effect<boolean> => {
  if (windowId === undefined || typeof browser.windows?.get !== "function") {
    return Effect.succeed(true);
  }
  const cached = windowFocusCache.get(windowId);
  if (cached !== undefined) return Effect.succeed(cached);
  return browserCall("read window", () => browser.windows.get(windowId)).pipe(
    Effect.map((win) => {
      const focused = win.focused !== false;
      windowFocusCache.set(windowId, focused);
      return focused;
    }),
    Effect.orElseSucceed(() => false),
  );
};
const knownTabById = new Map<number, Tab>();

function rememberTab(tab: Tab | undefined): void {
  if (tab?.id === undefined) return;
  if (knownTabById.size >= 500 && !knownTabById.has(tab.id)) {
    const oldest = knownTabById.keys().next().value;
    if (oldest !== undefined) knownTabById.delete(oldest);
  }
  knownTabById.set(tab.id, tab);
}

/** Never fails: an unknown page state shows as such, and a fatal stop shows the stopped UI. */
const updateUiForTab = (tabId: number, knownTab?: Tab, knownSaved?: boolean) => {
  let shouldUpdateContextMenu = false;
  return Effect.gen(function* () {
    yield* storageHealthy;
    const tab: Tab =
      knownTab ??
      (yield* browserCall("read tab", () => browser.tabs.get(tabId)).pipe(
        Effect.tap((fetched) =>
          Effect.sync(() => rememberTab({ ...fetched, id: fetched.id ?? tabId })),
        ),
      ));
    rememberTab({ ...tab, id: tab.id ?? tabId });
    yield* storageHealthy;
    const url = tab.url?.trim();
    if (!url || !isValidHttpUrl(url)) {
      shouldUpdateContextMenu = tab.active !== false && (yield* isWindowFocused(tab.windowId));
      if (shouldUpdateContextMenu) {
        yield* browserCall("update menu", () =>
          browser.contextMenus.update("save-page", {
            title: "Save page",
            enabled: false,
          }),
        );
        yield* storageHealthy;
      }
      return;
    }
    const isSaved =
      knownSaved !== undefined
        ? knownSaved
        : Boolean(yield* getArticlesRepository.pipe(Effect.flatMap((repo) => repo.findSaved(url))));
    yield* storageHealthy;
    const uiCalls: Effect.Effect<unknown, BrowserFailure>[] = [];
    if (IS_CHROMIUM) {
      const state: PageStateMessage = { type: "pageState", tabId, saved: isSaved };
      // Quick Actions may not be installed.
      uiCalls.push(
        Effect.promise(() => browser.runtime.sendMessage(QUICK_ACTIONS_ID, state).catch(() => {})),
      );
    } else {
      uiCalls.push(
        browserCall("set page icon", () =>
          browser.pageAction.setIcon({ tabId, path: getIconPath(isSaved) }),
        ),
        browserCall("set page title", () =>
          Promise.resolve(
            browser.pageAction.setTitle({
              tabId,
              title: isSaved ? "Article saved" : "Save to Pouch",
            }),
          ),
        ),
        browserCall("show page action", () => browser.pageAction.show(tabId)),
      );
    }
    if (tab.active !== false) {
      uiCalls.push(
        isWindowFocused(tab.windowId).pipe(
          Effect.flatMap((focused) => {
            shouldUpdateContextMenu = focused;
            if (!focused) return Effect.void;
            return browserCall("update menu", () =>
              browser.contextMenus.update("save-page", {
                title: isSaved ? "Remove page" : "Save page",
                enabled: true,
              }),
            );
          }),
        ),
      );
    }
    yield* Effect.all(uiCalls, { concurrency: "unbounded", discard: true });
    yield* storageHealthy;
  }).pipe(
    Effect.catch((error) =>
      Effect.promise(async () => {
        if (!getStorageDiagnostic()) {
          logger.error("Error updating UI for tab:", error);
          if (shouldUpdateContextMenu) {
            await browser.contextMenus
              .update("save-page", { title: "Unable to determine page status", enabled: false })
              .catch(() => {});
          }
        }
        if (getStorageDiagnostic()) await showFatalUi();
      }),
    ),
    // Shutdown waits for dispatched browser calls, so the fatal UI is applied after them.
    Effect.uninterruptible,
  );
};
// Popup-initiated saves and deletes bypass the page-action toggle, so the
// icon and the context-menu entry would go stale until the next navigation or
// tab switch. Refresh the tab the popup is acting on.
const refreshActiveTabUiForWindow = (windowId?: number) =>
  Effect.gen(function* () {
    const queryInfo: browser.tabs._QueryQueryInfo =
      windowId !== undefined ? { active: true, windowId } : { active: true, currentWindow: true };
    const tabs = yield* browserCall("query tabs", () => browser.tabs.query(queryInfo));
    const tab = tabs[0];
    rememberTab(tab);
    if (tab?.id !== undefined) yield* updateUiForTab(tab.id, tab);
  }).pipe(
    Effect.catchTag("BrowserFailure", (error) =>
      Effect.sync(() => logger.error("Error refreshing active tab UI:", error)),
    ),
  );
const refreshActiveTabUi = refreshActiveTabUiForWindow();
function isValidHttpUrl(url: string) {
  try {
    const urlObj = new URL(url);
    return urlObj.protocol === "http:" || urlObj.protocol === "https:";
  } catch {
    return false;
  }
}
const onTabUpdated = (
  tabId: number,
  changeInfo: browser.tabs._OnUpdatedChangeInfo,
  tab: browser.tabs.Tab,
) => {
  if (changeInfo.status === "complete" || changeInfo.url !== undefined) {
    const updatedTab: Tab = changeInfo.url !== undefined ? { ...tab, url: changeInfo.url } : tab;
    rememberTab({ ...updatedTab, id: tabId });
    void run("Tab update", updateUiForTab(tabId, updatedTab));
  }
};
// Chromium has no filter argument and rejects one.
if (IS_CHROMIUM) {
  browser.tabs.onUpdated.addListener(onTabUpdated);
} else {
  browser.tabs.onUpdated.addListener(onTabUpdated, { properties: ["status", "url"] });
}
browser.tabs.onRemoved?.addListener((tabId) => {
  knownTabById.delete(tabId);
});
const handleTabActivated = (activeInfo: { tabId: number; windowId?: number }) =>
  Effect.gen(function* () {
    const cached = knownTabById.get(activeInfo.tabId);
    if (cached) {
      const optimisticTab: Tab = {
        ...cached,
        id: activeInfo.tabId,
        active: true,
        ...(activeInfo.windowId !== undefined ? { windowId: activeInfo.windowId } : {}),
      };
      // Apply cached tab UI immediately while verifying the live tab in parallel.
      const [, freshTab] = yield* Effect.all(
        [
          updateUiForTab(activeInfo.tabId, optimisticTab),
          browserCall("read tab", () => browser.tabs.get(activeInfo.tabId)).pipe(
            Effect.orElseSucceed(() => undefined),
          ),
        ],
        { concurrency: "unbounded" },
      );
      if (freshTab) {
        const normalizedFresh: Tab = { ...freshTab, id: freshTab.id ?? activeInfo.tabId };
        rememberTab(normalizedFresh);
        if (
          normalizedFresh.url !== optimisticTab.url ||
          normalizedFresh.windowId !== optimisticTab.windowId
        ) {
          yield* updateUiForTab(activeInfo.tabId, normalizedFresh);
        }
      }
      return;
    }
    yield* updateUiForTab(activeInfo.tabId);
  });
browser.tabs.onActivated.addListener((activeInfo) =>
  run("Tab activation", handleTabActivated(activeInfo)),
);
const WINDOW_ID_NONE = browser.windows?.WINDOW_ID_NONE ?? -1;
browser.windows?.onFocusChanged?.addListener((windowId) => {
  windowFocusCache.clear();
  if (windowId === WINDOW_ID_NONE || windowId === -1) return;
  windowFocusCache.set(windowId, true);
  void run("Window focus", refreshActiveTabUiForWindow(windowId));
});

// A menu or alarm created while shutdown starts is disabled or cleared before shutdown completes.
const createMenu = (properties: browser.menus._CreateCreateProperties) =>
  Effect.gen(function* () {
    yield* storageHealthy;
    yield* Effect.callback<void, BrowserFailure>((resume) => {
      browser.contextMenus.create(properties, () =>
        resume(
          browser.runtime.lastError
            ? Effect.fail(new BrowserFailure("create menu", "rejected"))
            : Effect.void,
        ),
      );
    });
    if (getStorageDiagnostic()) yield* Effect.promise(showFatalUi);
  }).pipe(Effect.uninterruptible, Effect.andThen(storageHealthy));

const createMaintenanceAlarm = (name: string, periodInMinutes: number) =>
  Effect.gen(function* () {
    yield* storageHealthy;
    yield* browserCall("create alarm", () => browser.alarms.create(name, { periodInMinutes }));
    if (getStorageDiagnostic()) yield* Effect.promise(() => browser.alarms.clear(name));
  }).pipe(Effect.uninterruptible, Effect.andThen(storageHealthy));

// Install and browser start; Chromium's menus and alarms outlive its service worker.
const initialize = Effect.runSync(
  Effect.cachedWithTTL(
    Effect.gen(function* () {
      yield* storageHealthy;
      yield* startup;
      yield* storageHealthy;
      // Menus and alarms first: a Chromium service worker may be stopped while
      // the filter lists or the first sync still load.
      const menus = Effect.gen(function* () {
        yield* browserCall("remove menus", () => browser.contextMenus.removeAll());
        yield* createMenu({ id: "save-link", title: "Save link", contexts: ["link"] });
        yield* createMenu({
          id: "save-page",
          title: "Save page",
          contexts: [IS_CHROMIUM ? "action" : "browser_action"] as browser.menus.ContextType[],
        });
      }).pipe(
        Effect.retry({
          times: 2,
          schedule: Schedule.spaced(500),
          while: (error) => error instanceof BrowserFailure,
        }),
      );
      yield* menus.pipe(
        Effect.catchTag("BrowserFailure", (error) =>
          Effect.sync(() => logger.warn("Menu setup failed", error)),
        ),
      );
      for (const [name, period] of [
        ["refresh", REFRESH_INTERVAL],
        ["refresh-filters", 24 * 60],
      ] as const) {
        yield* createMaintenanceAlarm(name, period).pipe(
          Effect.retry({
            times: 2,
            schedule: Schedule.spaced(500),
            while: (error) => error instanceof BrowserFailure,
          }),
          Effect.catchTag("BrowserFailure", (error) =>
            Effect.sync(() => logger.warn("Alarm setup failed", name, error)),
          ),
        );
      }
      yield* urlCanonizer;
      yield* storageHealthy;
      logger.info("Background script initialized");
      yield* getArticlesRepository;
      yield* syncInBackground("Initial sync");
      yield* storageHealthy;
      yield* refreshActiveTabUi;
    }),
    (exit) => (Exit.isSuccess(exit) ? Infinity : 0),
  ),
);
browser.alarms.onAlarm.addListener((alarm) =>
  run(
    `Alarm ${alarm.name}`,
    Effect.gen(function* () {
      yield* storageHealthy;
      yield* startup;
      yield* storageHealthy;
      if (alarm.name === TOKEN_CHECK_ALARM_NAME) {
        // Clear any legacy repeating alarm from earlier versions; checkAndRefreshTokens
        // stays safe (no password login, no token drop) if invoked before cleanup.
        yield* tokenManager.clearLegacyAlarm;
        yield* tokenManager.checkAndRefreshTokens;
      } else if (alarm.name === FLUSH_PENDING_SAVES_ALARM) {
        yield* flushPendingSavesAndUpdateAlarm();
      } else if (alarm.name === "refresh") {
        yield* forkDetachLogged("Periodic pending saves", flushPendingSavesAndUpdateAlarm());
        const repository = yield* getArticlesRepository;
        // Let the adapter decide the sync mode based on history and idle state
        const result = yield* repository.syncWithAPI();
        logger.info("Periodic sync completed", {
          mode: result.syncResult.mode,
          total: result.total,
          metadata: result.syncResult.metadata,
          syncDecision: result.syncResult.metadata?.syncDecision,
        });
      } else if (alarm.name === "refresh-filters") {
        logger.info("Refreshing filter lists...");
        yield* storagePromise(refreshFilterLists);
        logger.info("Filter lists refreshed successfully");
      }
    }),
  ),
);
// Bookmarks also change in the browser itself and through its own sync, often many at a time.
let bookmarksTimer: ReturnType<typeof setTimeout> | undefined;
const onBookmarksChanged = () => {
  clearTimeout(bookmarksTimer);
  bookmarksTimer = setTimeout(() => {
    void run(
      "Bookmark change",
      Effect.gen(function* () {
        yield* getArticlesRepository;
        if (initializedSettings?.backend !== "bookmarks") return;
        yield* syncInBackground("Sync after bookmark change");
        yield* refreshActiveTabUi;
      }),
    );
  }, 1000);
};
browser.bookmarks?.onCreated?.addListener(onBookmarksChanged);
browser.bookmarks?.onRemoved?.addListener(onBookmarksChanged);
browser.bookmarks?.onChanged?.addListener(onBookmarksChanged);
browser.bookmarks?.onMoved?.addListener(onBookmarksChanged);
browser.storage.onChanged?.addListener((changes, areaName) => {
  if (areaName !== "sync") return;
  const local = writingSettings;
  // Other devices can change settings while sync.set is in flight. Queue those
  // events behind the write lock and reread the effective settings there.
  if (
    local &&
    Object.entries(changes).every(
      ([key, change]) =>
        JSON.stringify(change.newValue) === JSON.stringify(local[key as keyof Settings]),
    )
  )
    return;
  if (!Object.keys(changes).some((key) => SETTINGS_KEYS.has(key))) return;
  void run("Sync settings change", handleSyncSettingsChange(changes));
});

browser.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === "install" || details.reason === "update") {
    await run("Initialization", initialize);
  }
  if (details.reason === "update") {
    // Users upgrading from the wide-host-permission version lose network
    // access until they re-grant it for their backend's origin.
    await warnIfPermissionsMissing();
  }
});

browser.runtime.onStartup.addListener(() => run("Initialization", initialize));

// Chromium's service worker comes and goes: it initializes on install and
// browser start, and its menus and alarms outlive it.
void run("Initialization", IS_CHROMIUM ? startup : initialize);
