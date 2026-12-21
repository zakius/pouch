import {
  initializeStorageDiagnostics,
  isStorageStopped,
  registerStorageDiagnosticsListener,
  showStorageDiagnostic,
} from "../utils/storage-diagnostics-ui";
import "../utils/chromium";
import type { Article } from "../types/common";
import { logger } from "../utils/logger";
import { isPopupPreview, POPUP_PAGE_SIZE, POPUP_PREVIEW_KEY } from "../utils/popup-preview";

const searchInput = document.getElementById("search") as HTMLInputElement | null;
const articlesContainer = document.getElementById("articles");
const prevButton = document.getElementById("prev-page") as HTMLButtonElement | null;
const nextButton = document.getElementById("next-page") as HTMLButtonElement | null;
const pageInfo = document.getElementById("page-info");
const pageSelect = document.getElementById("page-select") as HTMLSelectElement | null;
const savePageButton = document.getElementById("save-page-button") as HTMLButtonElement | null;
const articleListContainer = document.getElementById("article-list");
const emptyMessage = document.getElementById("empty-message");
const noResultsMessage = document.getElementById("no-results-message");

let currentTab: browser.tabs.Tab | undefined;
let savedArticleForCurrentPage: Article | undefined;
const itemsPerPage = POPUP_PAGE_SIZE;
let currentPage = 1;
let totalPages = 1;
let renderedTotalPages = -1;
let isLoadingArticles = false;
let listRendered = false;
/** The list shows the stored preview, which may belong to an account the settings just left. */
let listIsPreview = false;
let isSavingOrDeleting = false;
let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
let latestRequestId = 0;
let pendingReload = false;
const fallbackSearchDebounceMs = 50;
const deleteConfirmMs = 4000;
let deleteArmTimer: ReturnType<typeof setTimeout> | undefined;

/** Local write-through article cache (newest first). Undefined only in legacy/mock fallback mode. */
let cachedArticles: Article[] | undefined;
let cachedHaystacks: string[] | undefined;
let pendingSaveStatuses: Record<string, { needsAttention: boolean; lastError?: string }> = {};
let normalizeOnCompare = false;
let listenersBound = false;
let localPendingSeq = 0;
const pendingLocalSaves = new Map<string, { cancelled: boolean }>();
let errorBannerEl: HTMLElement | null = null;

interface PopupStateResponse {
  diagnostic?: unknown;
  articles?: Article[];
  savedArticle?: Article;
  pendingSaves?: Record<string, { needsAttention: boolean; lastError?: string }>;
  /** Why sync keeps failing, if the user should know. */
  syncProblem?: string;
  normalizeOnCompare?: boolean;
  error?: string;
  code?: string;
}

type CacheUpdatedMessage = {
  type: "cacheUpdated";
  event?:
    | { type: "optimisticSave"; article: Article }
    | { type: "optimisticDelete"; id: number | string; article?: Article }
    | { type: "reconciledSave"; optimisticId: string; article: Article }
    | { type: "synced"; total: number };
};

type SaveDeferredMessage = {
  type: "saveDeferred";
  optimisticId: string;
  needsAttention: boolean;
  error?: string;
};

type MutationRollbackMessage = {
  type: "mutationRollback";
  operation: "save" | "delete";
  optimisticId?: string;
  url?: string;
  article?: Article;
  error?: string;
};

function bindStaticListeners(): void {
  if (listenersBound) return;
  listenersBound = true;
  document.body.addEventListener("click", handleBodyClick);
  searchInput?.addEventListener("input", handleSearch);
  pageSelect?.addEventListener("change", handlePageSelect);
  browser.runtime.onMessage.addListener(
    (
      message: unknown,
      _sender: browser.runtime.MessageSender,
      sendResponse: (response?: unknown) => void,
    ): boolean | undefined => {
      if (!message || typeof message !== "object" || !("type" in message)) return undefined;
      if (message.type === "cacheUpdated") {
        handleCacheUpdated(message as CacheUpdatedMessage);
        return undefined;
      }
      if (message.type === "saveDeferred") {
        handleSaveDeferred(message as SaveDeferredMessage);
        sendResponse({ handled: true });
        return false;
      }
      if (message.type === "mutationRollback") {
        handleMutationRollback(message as MutationRollbackMessage);
        sendResponse({ handled: true });
        return false;
      }
      return undefined;
    },
  );
}

function invalidateHaystacks(): void {
  cachedHaystacks = undefined;
}

function sortArticlesDesc(articles: Article[]): Article[] {
  return [...articles].sort((a, b) => {
    if (b.created_at > a.created_at) return 1;
    if (b.created_at < a.created_at) return -1;
    return 0;
  });
}

function findMatchingArticleInCache(url: string): Article | undefined {
  if (!cachedArticles) return undefined;
  // Another user's shared link is not the user's own saved page.
  const own = cachedArticles.filter((article) => !article.excludeFromReconciliation);
  for (const article of own) {
    if (article.url === url || article.givenUrl === url) return article;
  }
  if (normalizeOnCompare) {
    for (const article of own) {
      if (article.canonicalUrl === url || article.canonicalGivenUrl === url) return article;
    }
  }
  return undefined;
}

function renderSavePageButton(): void {
  if (isStorageStopped() || !savePageButton) return;
  const url = currentTab?.url?.trim();
  if (!url || !isValidHttpUrl(url)) {
    savedArticleForCurrentPage = undefined;
    savePageButton.disabled = true;
    savePageButton.style.display = "none";
    return;
  }
  if (savedArticleForCurrentPage) {
    savePageButton.textContent = "✓";
    savePageButton.title = "Remove current page";
    savePageButton.setAttribute("aria-label", "Remove current page");
    savePageButton.classList.add("saved");
  } else {
    savePageButton.textContent = "+";
    savePageButton.title = "Save current page";
    savePageButton.setAttribute("aria-label", "Save current page");
    savePageButton.classList.remove("saved");
  }
  savePageButton.disabled = savePageButton.classList.contains("is-busy");
  savePageButton.style.display = "block";
}

function syncCurrentTabSavedFromCache(): void {
  const url = currentTab?.url?.trim();
  if (!url || !isValidHttpUrl(url) || !cachedArticles) return;
  savedArticleForCurrentPage = findMatchingArticleInCache(url);
  renderSavePageButton();
}

function getFilteredCachedArticles(searchTerm: string): Article[] {
  if (!cachedArticles) return [];
  if (!searchTerm) return cachedArticles;
  const searchWords = searchTerm.split(/\s+/);
  if (!cachedHaystacks) {
    cachedHaystacks = cachedArticles.map((a) =>
      `${a.title || ""}\0${a.url || ""}\0${a.givenUrl || ""}`.toLowerCase(),
    );
  }
  const matched: Article[] = [];
  for (let i = 0; i < cachedArticles.length; i++) {
    const haystack = cachedHaystacks[i];
    let ok = true;
    for (const word of searchWords) {
      if (!haystack.includes(word)) {
        ok = false;
        break;
      }
    }
    if (ok) matched.push(cachedArticles[i]);
  }
  return matched;
}

function renderFromLocalCache(): void {
  if (isStorageStopped() || !cachedArticles) return;
  const searchTerm = (searchInput?.value || "").trim().toLowerCase();
  const filtered = getFilteredCachedArticles(searchTerm);
  const total = filtered.length;
  const pages = Math.ceil(total / itemsPerPage);
  const safePage = pages === 0 ? 1 : Math.min(Math.max(1, currentPage), pages);
  currentPage = safePage;
  totalPages = pages || 1;
  const start = (safePage - 1) * itemsPerPage;
  const slice = filtered.slice(start, start + itemsPerPage);
  displayArticles(slice);
}

function handleCacheUpdated(message: CacheUpdatedMessage): void {
  if (isStorageStopped() || !cachedArticles || !message.event) return;
  const { event } = message;
  if (event.type === "reconciledSave") {
    const hadBadge = event.optimisticId in pendingSaveStatuses;
    delete pendingSaveStatuses[event.optimisticId];
    const idx = cachedArticles.findIndex((a) => String(a.id) === event.optimisticId);
    if (idx >= 0) {
      cachedArticles[idx] = event.article;
      invalidateHaystacks();
      if (hadBadge) {
        renderFromLocalCache();
      } else {
        const btn = articlesContainer?.querySelector<HTMLButtonElement>(
          `.delete-button[data-article-id="${CSS.escape ? CSS.escape(event.optimisticId) : event.optimisticId}"]`,
        );
        if (btn) btn.dataset.articleId = String(event.article.id);
      }
    }
    if (
      savedArticleForCurrentPage &&
      String(savedArticleForCurrentPage.id) === event.optimisticId
    ) {
      savedArticleForCurrentPage = event.article;
    }
    return;
  }
  if (event.type === "optimisticSave") {
    const idStr = String(event.article.id);
    if (!cachedArticles.some((a) => String(a.id) === idStr || a.url === event.article.url)) {
      cachedArticles = [event.article, ...cachedArticles];
      invalidateHaystacks();
      syncCurrentTabSavedFromCache();
      renderFromLocalCache();
    }
    return;
  }
  if (event.type === "optimisticDelete") {
    const idStr = String(event.id);
    delete pendingSaveStatuses[idStr];
    const beforeLen = cachedArticles.length;
    cachedArticles = cachedArticles.filter((a) => String(a.id) !== idStr);
    if (cachedArticles.length !== beforeLen) {
      invalidateHaystacks();
      syncCurrentTabSavedFromCache();
      renderFromLocalCache();
    }
    return;
  }
  if (event.type === "synced") {
    void refreshLocalSnapshot();
  }
}

function handleSaveDeferred(message: SaveDeferredMessage): void {
  if (isStorageStopped()) return;
  pendingSaveStatuses[message.optimisticId] = {
    needsAttention: message.needsAttention,
    ...(message.error ? { lastError: message.error } : {}),
  };
  if (cachedArticles) {
    renderFromLocalCache();
  }
  if (message.needsAttention) {
    const reason = message.error || "Sync needs attention.";
    showRollbackBanner(
      `Saved locally, couldn't sync yet: ${reason}`,
      /permission|settings/i.test(reason),
    );
  }
}

function handleMutationRollback(message: MutationRollbackMessage): void {
  if (isStorageStopped()) return;
  if (cachedArticles) {
    if (message.operation === "save") {
      cachedArticles = cachedArticles.filter(
        (a) =>
          (message.optimisticId === undefined || String(a.id) !== message.optimisticId) &&
          (message.url === undefined || a.url !== message.url),
      );
      invalidateHaystacks();
      syncCurrentTabSavedFromCache();
      renderFromLocalCache();
    } else if (message.operation === "delete" && message.article) {
      const restored = message.article;
      if (
        !cachedArticles.some((a) => String(a.id) === String(restored.id) || a.url === restored.url)
      ) {
        cachedArticles = sortArticlesDesc([restored, ...cachedArticles]);
        invalidateHaystacks();
      }
      syncCurrentTabSavedFromCache();
      renderFromLocalCache();
    }
  }
  const action = message.operation === "save" ? "Save" : "Delete";
  const reason = message.error || `${action} failed and was undone.`;
  const text = `${action} failed and was undone: ${reason}`;
  showRollbackBanner(text, /permission|settings/i.test(reason));
}

function dismissErrorBanner(): void {
  if (errorBannerEl) {
    errorBannerEl.remove();
    errorBannerEl = null;
  }
}

function showRollbackBanner(message: string, showSettingsLink = false): void {
  announce(message);
  dismissErrorBanner();
  if (!articleListContainer) return;
  const banner = document.createElement("div");
  banner.className = "error-banner";
  banner.setAttribute("role", "alert");
  const textSpan = document.createElement("span");
  textSpan.appendChild(document.createTextNode(message));
  if (showSettingsLink) {
    textSpan.appendChild(document.createTextNode(" "));
    const link = document.createElement("a");
    link.href = "#";
    link.id = "open-settings-link";
    link.className = "settings-link";
    link.textContent = "Check Settings";
    textSpan.appendChild(link);
  }
  banner.appendChild(textSpan);
  const closeBtn = document.createElement("button");
  closeBtn.className = "error-banner-dismiss";
  closeBtn.textContent = "×";
  closeBtn.title = "Dismiss";
  closeBtn.setAttribute("aria-label", "Dismiss error");
  banner.appendChild(closeBtn);
  if (typeof articleListContainer.prepend === "function") {
    articleListContainer.prepend(banner);
  } else {
    articleListContainer.appendChild(banner);
  }
  errorBannerEl = banner;
}

async function refreshLocalSnapshot(): Promise<void> {
  if (isStorageStopped()) return;
  const url = currentTab?.url?.trim();
  const validUrl = url && isValidHttpUrl(url) ? url : undefined;
  try {
    const response = (await browser.runtime.sendMessage({
      type: "getPopupState",
      payload: validUrl ? { url: validUrl } : {},
    })) as PopupStateResponse | undefined;
    if (showStorageDiagnostic(response) || isStorageStopped()) return;
    if (response && Array.isArray(response.articles)) {
      cachedArticles = response.articles;
      pendingSaveStatuses = response.pendingSaves ?? {};
      invalidateHaystacks();
      normalizeOnCompare = response.normalizeOnCompare === true;
      if (validUrl) {
        savedArticleForCurrentPage = response.savedArticle ?? findMatchingArticleInCache(validUrl);
        renderSavePageButton();
      }
      renderFromLocalCache();
    }
  } catch (error) {
    logger.error("Error refreshing local snapshot:", error);
  }
}

/** The first page the background stored, read without waking a stopped service worker. */
function readPopupPreview(): Promise<unknown> {
  return Promise.resolve()
    .then(() => browser.storage.local.get(POPUP_PREVIEW_KEY))
    .then(
      (result: Record<string, unknown> | undefined) => result?.[POPUP_PREVIEW_KEY],
      () => undefined,
    );
}

/** Draws the stored first page until the background's full answer replaces it. */
function renderPopupPreview(preview: unknown): void {
  // The background's answer, a search or a page change may have drawn the list already.
  if (listRendered || cachedArticles !== undefined || isStorageStopped()) return;
  if (currentPage !== 1 || searchInput?.value.trim()) return;
  if (!isPopupPreview(preview) || preview.articles.length === 0) return;
  pendingSaveStatuses = preview.pendingSaves;
  totalPages = Math.max(1, Math.ceil(preview.total / itemsPerPage));
  displayArticles(preview.articles);
  listIsPreview = true;
}

async function initializePopup(): Promise<void> {
  try {
    cachedArticles = undefined;
    listRendered = false;
    listIsPreview = false;
    pendingSaveStatuses = {};
    invalidateHaystacks();
    renderedTotalPages = -1;
    currentPage = 1;
    totalPages = 1;
    dismissErrorBanner();
    if (savePageButton) {
      savePageButton.disabled = true;
    }
    savedArticleForCurrentPage = undefined;
    bindStaticListeners();
    registerStorageDiagnosticsListener((message) => showError(message));
    if (isStorageStopped()) return;
    logger.debug("Initializing popup...");

    // Start tab query and single-IPC bootstrap in parallel so popup opens in one RTT.
    const tabsPromise = browser.tabs.query({
      active: true,
      currentWindow: true,
    });
    const bootstrapPromise = (
      browser.runtime.sendMessage({
        type: "getPopupState",
        payload: {},
      }) as Promise<PopupStateResponse | undefined>
    ).catch(() => undefined);
    void readPopupPreview().then(renderPopupPreview);

    const [tabs, bootstrap] = await Promise.all([tabsPromise, bootstrapPromise]);
    if (isStorageStopped()) return;
    currentTab = tabs[0];

    if (
      bootstrap &&
      (showStorageDiagnostic(bootstrap) || showStorageDiagnostic(bootstrap.diagnostic))
    ) {
      return;
    }

    // Fast local-cache path: single IPC returned sorted articles + healthy diagnostic.
    if (bootstrap && Array.isArray(bootstrap.articles) && !bootstrap.error) {
      cachedArticles = bootstrap.articles;
      pendingSaveStatuses = bootstrap.pendingSaves ?? {};
      normalizeOnCompare = bootstrap.normalizeOnCompare === true;
      renderFromLocalCache();
      if (bootstrap.syncProblem)
        showRollbackBanner(`Pouch can't sync your articles: ${bootstrap.syncProblem}`, true);
      const url = currentTab?.url?.trim();
      if (!url || !isValidHttpUrl(url)) {
        renderSavePageButton();
      } else if (!normalizeOnCompare) {
        savedArticleForCurrentPage = findMatchingArticleInCache(url);
        renderSavePageButton();
      } else {
        // Reconcile canonical URL match with background while showing fast cache match.
        savedArticleForCurrentPage = findMatchingArticleInCache(url);
        renderSavePageButton();
        void updateSavePageButtonState();
      }
      return;
    }

    // Fallback path (e.g., mocked runtimes that implement getArticles/checkArticle individually).
    await initializeStorageDiagnostics((message) => showError(message));
    if (isStorageStopped()) return;
    if (!searchInput || !pageSelect) return;
    await Promise.all([loadRecentArticles(), updateSavePageButtonState()]);
  } catch (error: unknown) {
    logger.error("Error initializing popup:", error);
    if (isStorageStopped()) return;
    const errorMessage = error instanceof Error ? error.message : "Failed to initialize popup";
    showError(`Could not load articles. ${errorMessage}`, true);
  }
}

async function loadRecentArticles(): Promise<boolean> {
  if (isStorageStopped()) return false;
  if (cachedArticles !== undefined) {
    renderFromLocalCache();
    return true;
  }
  if (isLoadingArticles) {
    pendingReload = true;
    return true;
  }
  isLoadingArticles = true;
  const requestId = ++latestRequestId;
  if (articleListContainer) {
    articleListContainer.classList.add("is-loading");
    articleListContainer.setAttribute("aria-busy", "true");
  }
  try {
    const searchTerm = (searchInput?.value || "").trim().toLowerCase();
    logger.debug("Requesting recent articles from background script...");

    const response = (await browser.runtime.sendMessage({
      type: "getArticles",
      payload: {
        page: currentPage,
        perPage: itemsPerPage,
        search: searchTerm,
      },
    })) as
      | {
          items?: Article[];
          page?: number;
          pages?: number;
          total?: number;
          error?: string;
        }
      | undefined;

    // Once the background's full list arrived, it answers pages and searches itself.
    if (requestId !== latestRequestId || cachedArticles !== undefined) {
      logger.debug("Discarding stale articles response:", requestId);
      return true;
    }

    logger.debug("Received response from background:", response);

    if (showStorageDiagnostic(response) || isStorageStopped()) return false;
    if (!response) {
      throw new Error("No response from background service.");
    }
    if (response.error) {
      logger.error("Background script reported error:", response.error);
      showError(response.error, true);
      return false;
    }

    const newTotalPages = response.pages ?? 0;
    const requestedPage = response.page ?? 1;

    if (newTotalPages > 0 && requestedPage > newTotalPages) {
      currentPage = newTotalPages;
      isLoadingArticles = false;
      return await loadRecentArticles();
    }

    totalPages = newTotalPages || 1;
    currentPage = requestedPage;

    const responsePages = response.pages ?? 0;
    if ((response.items?.length ?? 0) === 0 && responsePages >= 1 && currentPage > responsePages) {
      currentPage = responsePages;
      isLoadingArticles = false;
      return await loadRecentArticles();
    }
    displayArticles(response.items || []);
    return true;
  } catch (error) {
    logger.error("Runtime error:", error);
    if (isStorageStopped()) return false;
    showError("Could not connect to the background service.", false);
    return false;
  } finally {
    isLoadingArticles = false;
    if (articleListContainer) {
      articleListContainer.classList.remove("is-loading");
      articleListContainer.setAttribute("aria-busy", "false");
    }
    if (pendingReload && !isStorageStopped()) {
      pendingReload = false;
      void loadRecentArticles();
    }
  }
}

function displayArticles(articles: Article[]): void {
  logger.debug("Displaying articles:", articles);
  if (
    !prevButton ||
    !nextButton ||
    !pageInfo ||
    !pageSelect ||
    !articlesContainer ||
    !articleListContainer ||
    !emptyMessage ||
    !noResultsMessage
  ) {
    return;
  }
  listRendered = true;
  listIsPreview = false;
  logger.debug(`Page ${currentPage} of ${totalPages}, showing ${articles.length} articles.`);
  const searchValue = searchInput?.value || "";
  const searchTerm = searchValue.trim().toLowerCase();
  const hasArticles = articles.length > 0;
  const isSearching = searchTerm !== "";
  emptyMessage.style.display = !hasArticles && !isSearching ? "block" : "none";
  noResultsMessage.style.display = !hasArticles && isSearching ? "block" : "none";
  articlesContainer.style.display = hasArticles ? "block" : "none";
  const pagination = document.querySelector<HTMLElement>(".pagination");
  if (pagination) {
    pagination.style.display = totalPages > 1 ? "flex" : "none";
  }
  // If page is empty (not a search) and not the first page, step back
  if (!hasArticles && !isSearching && currentPage > 1) {
    currentPage = Math.min(currentPage - 1, Math.max(totalPages, 1));
    if (cachedArticles !== undefined) {
      renderFromLocalCache();
    } else {
      void loadRecentArticles();
    }
    return;
  }
  prevButton.disabled = currentPage === 1;
  nextButton.disabled = currentPage === totalPages || totalPages === 0;
  pageInfo.textContent = `of ${totalPages}`;
  if (renderedTotalPages !== totalPages) {
    pageSelect.innerHTML = "";
    const optionsTarget: DocumentFragment | HTMLSelectElement =
      typeof document.createDocumentFragment === "function"
        ? document.createDocumentFragment()
        : pageSelect;
    for (let i = 1; i <= totalPages; i++) {
      const option = document.createElement("option");
      option.value = String(i);
      option.textContent = String(i);
      if (i === currentPage) {
        option.selected = true;
      }
      optionsTarget.appendChild(option);
    }
    if (optionsTarget !== pageSelect) {
      pageSelect.appendChild(optionsTarget);
    }
    renderedTotalPages = totalPages;
  }
  pageSelect.value = String(currentPage);

  articlesContainer.innerHTML = "";
  const listTarget: DocumentFragment | HTMLElement =
    typeof document.createDocumentFragment === "function"
      ? document.createDocumentFragment()
      : articlesContainer;
  for (const article of articles) {
    logger.debug("Creating element for article:", article.title);
    const articleElement = createArticleElement(article);
    listTarget.appendChild(articleElement);
  }
  if (listTarget !== articlesContainer) {
    articlesContainer.appendChild(listTarget);
  }
}

function handleSearch(): void {
  const searchValue = searchInput?.value || "";
  const trimmedSearch = searchValue.trim();
  if (trimmedSearch.length > 1000) {
    logger.warn("Search term too long, truncating");
    if (searchInput) {
      searchInput.value = trimmedSearch.substring(0, 1000);
    }
  }
  currentPage = 1;
  clearTimeout(searchDebounceTimer);
  if (cachedArticles !== undefined) {
    renderFromLocalCache();
    return;
  }
  searchDebounceTimer = setTimeout(() => {
    void loadRecentArticles();
  }, fallbackSearchDebounceMs);
}

function handleBodyClick(event: MouseEvent): void {
  const target = event.target as HTMLElement;
  if (!target) return;

  if (target.classList.contains("error-banner-dismiss")) {
    event.preventDefault();
    dismissErrorBanner();
    return;
  }

  const deleteButton = target.classList.contains("delete-button")
    ? (target as HTMLButtonElement)
    : target.closest<HTMLButtonElement>(".delete-button");
  if (deleteButton) {
    event.preventDefault();
    event.stopPropagation();
    void handleDeleteArticle(deleteButton);
    return;
  }

  disarmDeleteButton();
  if (target.id === "settings-button" || target.closest("#settings-button")) {
    event.preventDefault();
    void browser.runtime.openOptionsPage();
    return;
  }

  if (target.id === "save-page-button" || target.closest("#save-page-button")) {
    event.preventDefault();
    if (savePageButton && !savePageButton.disabled) {
      void handleSavePageClick();
    }
    return;
  }

  if (target.id === "prev-page" || target.closest("#prev-page")) {
    event.preventDefault();
    const button = (
      target.id === "prev-page" ? target : target.closest("#prev-page")
    ) as HTMLButtonElement;
    if (button && !button.disabled) {
      changePage(-1);
    }
    return;
  }

  if (target.id === "next-page" || target.closest("#next-page")) {
    event.preventDefault();
    const button = (
      target.id === "next-page" ? target : target.closest("#next-page")
    ) as HTMLButtonElement;
    if (button && !button.disabled) {
      changePage(1);
    }
    return;
  }

  if (target.id === "open-settings-link" || target.classList.contains("settings-link")) {
    event.preventDefault();
    void browser.runtime.openOptionsPage();
    return;
  }
}

function disarmDeleteButton(): void {
  clearTimeout(deleteArmTimer);
  deleteArmTimer = undefined;
  const armed = document.querySelector<HTMLButtonElement>(".delete-button.is-arming");
  if (!armed) return;
  armed.classList.remove("is-arming");
  armed.textContent = "×";
  armed.title = "Delete article";
  armed.setAttribute("aria-label", "Delete article");
}

function errorMessageFor(
  error: unknown,
  fallback: string,
): { text: string; needsSettings: boolean } {
  const message = error instanceof Error && error.message ? error.message : "";
  if (isStorageStopped()) return { text: message, needsSettings: false };
  // Background errors are written for the user (wrong credentials, server down, "Do not repeat
  // it"); a generic retry hint would hide the cause and the next step.
  const text = error instanceof BackgroundError && message ? message : fallback;
  return { text, needsSettings: /permission|settings/i.test(text) };
}

function focusAfterRowDelete(rowIndex: number): void {
  const links = articlesContainer?.querySelectorAll<HTMLElement>(".article-content");
  (links?.[Math.min(rowIndex, links.length - 1)] ?? searchInput)?.focus();
}

async function handleDeleteArticle(button: HTMLButtonElement): Promise<void> {
  if (isStorageStopped() || listIsPreview) return;
  if (cachedArticles === undefined && isSavingOrDeleting) return;
  if (!button.classList.contains("is-arming")) {
    disarmDeleteButton();
    button.classList.add("is-arming");
    button.textContent = "Remove?";
    button.title = "Confirm delete";
    button.setAttribute("aria-label", "Confirm delete");
    deleteArmTimer = setTimeout(() => disarmDeleteButton(), deleteConfirmMs);
    return;
  }
  disarmDeleteButton();
  const articleIdStr = button.dataset.articleId;
  if (!articleIdStr) {
    logger.warn("Delete button missing article ID");
    return;
  }
  // Bookmark ids are strings in both APIs (GUIDs on Firefox, decimal strings
  // on Chromium). Coercing digit-looking Chromium ids to numbers made the
  // repository's strict id comparison silently miss the cached entry.
  const articleId = articleIdStr;
  const rowIndex = Array.from(articlesContainer?.querySelectorAll(".delete-button") ?? []).indexOf(
    button,
  );

  // Optimistic local-cache path: update UI immediately and send delete in background.
  if (cachedArticles !== undefined) {
    dismissErrorBanner();
    const pendingLocal = pendingLocalSaves.get(articleId);
    const removedIdx = cachedArticles.findIndex((a) => String(a.id) === articleId);
    const removedArticle = removedIdx >= 0 ? cachedArticles[removedIdx] : undefined;
    if (removedIdx >= 0) {
      cachedArticles = [
        ...cachedArticles.slice(0, removedIdx),
        ...cachedArticles.slice(removedIdx + 1),
      ];
      invalidateHaystacks();
    }
    if (savedArticleForCurrentPage && String(savedArticleForCurrentPage.id) === articleId) {
      savedArticleForCurrentPage = undefined;
      renderSavePageButton();
    }
    renderFromLocalCache();
    focusAfterRowDelete(rowIndex);
    announce("Article deleted.");

    if (pendingLocal) {
      pendingLocal.cancelled = true;
      return;
    }

    try {
      await sendBackgroundMessage({
        type: "deleteArticle",
        payload: { articleId },
      });
    } catch (error) {
      logger.error("Error deleting article:", error);
      if (isStorageStopped()) return;
      // Undo optimistic removal if background immediately rejected.
      if (removedArticle && cachedArticles) {
        if (!cachedArticles.some((a) => String(a.id) === articleId)) {
          cachedArticles = sortArticlesDesc([removedArticle, ...cachedArticles]);
          invalidateHaystacks();
        }
        syncCurrentTabSavedFromCache();
        renderFromLocalCache();
      }
      const { text, needsSettings } = errorMessageFor(
        error,
        "Failed to delete article. Please try again.",
      );
      showRollbackBanner(text, needsSettings);
    }
    return;
  }

  // Fallback path when running without local cache snapshot.
  isSavingOrDeleting = true;
  button.disabled = true;
  button.classList.add("is-busy");
  button.setAttribute("aria-busy", "true");
  try {
    await sendBackgroundMessage({
      type: "deleteArticle",
      payload: { articleId },
    });
    logger.debug("Article deleted, reloading list");
    await updateSavePageButtonState();
    const reloaded = await loadRecentArticles();
    if (reloaded) {
      // The re-render dropped the focused row; keep keyboard users in the list.
      focusAfterRowDelete(rowIndex);
      announce("Article deleted.");
    }
  } catch (error) {
    logger.error("Error deleting article:", error);
    const { text, needsSettings } = errorMessageFor(
      error,
      "Failed to delete article. Please try again.",
    );
    showError(text, needsSettings);
  } finally {
    isSavingOrDeleting = false;
    button.disabled = isStorageStopped();
    button.classList.remove("is-busy");
    button.setAttribute("aria-busy", "false");
  }
}

function changePage(offset: number): void {
  const newPage = currentPage + offset;
  if (newPage >= 1 && (totalPages === 0 || newPage <= totalPages)) {
    currentPage = newPage;
    if (cachedArticles !== undefined) {
      renderFromLocalCache();
    } else {
      void loadRecentArticles();
    }
  }
}

function handlePageSelect(event: Event): void {
  const target = event.target as HTMLSelectElement;
  if (!target) return;
  const pageValue = target.value;
  if (!pageValue || pageValue.trim() === "") return;
  const newPage = Number.parseInt(pageValue, 10);
  if (Number.isNaN(newPage) || newPage < 1 || newPage > totalPages) {
    logger.warn("Invalid page number selected:", newPage);
    return;
  }
  currentPage = newPage;
  if (cachedArticles !== undefined) {
    renderFromLocalCache();
  } else {
    void loadRecentArticles();
  }
}

function announce(message: string): void {
  const liveRegion = document.getElementById("sr-live");
  if (liveRegion) liveRegion.textContent = message;
}

function showError(message: string, showSettingsLink = false): void {
  if (!articlesContainer || !articleListContainer) return;
  dismissErrorBanner();
  announce(message);
  articlesContainer.innerHTML = "";
  const errorDiv = document.createElement("div");
  errorDiv.className = "error-message";
  const messageText = document.createTextNode(message);
  errorDiv.appendChild(messageText);
  if (showSettingsLink) {
    errorDiv.appendChild(document.createTextNode(" "));
    const link = document.createElement("a");
    link.href = "#";
    link.id = "open-settings-link";
    link.className = "settings-link";
    link.textContent = "Check Settings";
    errorDiv.appendChild(link);
  }
  articlesContainer.appendChild(errorDiv);
  articlesContainer.style.display = "block";
  if (emptyMessage) emptyMessage.style.display = "none";
  if (noResultsMessage) noResultsMessage.style.display = "none";
}

// A saved url or title can be a data: URL hundreds of KB long. Laying one out as
// a single unbroken text run is enough to take the popup down with it.
const MAX_DISPLAY_CHARS = 300;
function forDisplay(text: string): string {
  return text.length > MAX_DISPLAY_CHARS ? `${text.slice(0, MAX_DISPLAY_CHARS)}\u2026` : text;
}

function isValidHttpUrl(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

function createArticleElement(article: Article): HTMLElement {
  logger.debug("Creating article element:", article);
  if (!article.url || typeof article.url !== "string") {
    logger.warn("Invalid article URL:", article);
    throw new Error("Article URL is required and must be a string");
  }
  if (
    (typeof article.id !== "number" || article.id < 0 || !Number.isInteger(article.id)) &&
    (typeof article.id !== "string" || article.id.length === 0)
  ) {
    logger.warn("Invalid article ID:", article);
    throw new Error("Article ID is required and must be a non-negative integer");
  }
  const articleElement = document.createElement("div");
  articleElement.className = "article";
  const contentWrapper = document.createElement("a");
  contentWrapper.className = "article-content";
  // The server controls this url. Linked from an extension page, a data: url would
  // escape the browser's block on pages opening them as top-level documents.
  if (isValidHttpUrl(article.url)) {
    contentWrapper.href = article.url;
  } else {
    logger.warn("Not linking non-http(s) article URL:", article.url);
  }
  contentWrapper.target = "_blank";
  contentWrapper.rel = "noopener noreferrer";
  const titleElement = document.createElement("h3");
  titleElement.textContent = forDisplay(article.title || "");
  contentWrapper.appendChild(titleElement);
  const urlElement = document.createElement("p");
  urlElement.textContent = forDisplay(article.url);
  contentWrapper.appendChild(urlElement);
  articleElement.appendChild(contentWrapper);
  const pendingStatus = pendingSaveStatuses[String(article.id)];
  if (pendingStatus) {
    const badge = document.createElement("span");
    badge.className = pendingStatus.needsAttention
      ? "local-badge local-badge-attention"
      : "local-badge";
    badge.textContent = pendingStatus.needsAttention ? "Sync needed" : "Local";
    badge.title = pendingStatus.needsAttention
      ? pendingStatus.lastError || "Saved locally — check settings to sync"
      : "Saved locally — will sync automatically";
    articleElement.appendChild(badge);
  }
  const removeButton = document.createElement("button");
  removeButton.textContent = "×";
  removeButton.className = "delete-button";
  removeButton.title = "Delete article";
  removeButton.setAttribute("aria-label", "Delete article");
  removeButton.dataset.articleId = String(article.id);
  articleElement.appendChild(removeButton);
  return articleElement;
}

interface ErrorResponse {
  error?: string;
}
/** An error the background reported in its response, as opposed to a messaging failure. */
class BackgroundError extends Error {}
async function sendBackgroundMessage<T>(message: Record<string, unknown>): Promise<T> {
  const response = (await browser.runtime.sendMessage(message)) as ErrorResponse | undefined;
  showStorageDiagnostic(response);
  if (response?.error) {
    throw new BackgroundError(response.error);
  }
  return response as T;
}

async function updateSavePageButtonState(): Promise<void> {
  if (isStorageStopped()) return;
  const url = currentTab?.url?.trim();
  if (!savePageButton || !url || !isValidHttpUrl(url)) {
    savedArticleForCurrentPage = undefined;
    if (savePageButton) {
      savePageButton.disabled = true;
      savePageButton.style.display = "none";
    }
    return;
  }
  try {
    const response = await sendBackgroundMessage<Article | undefined>({
      type: "checkArticle",
      payload: { url },
    });
    if (isStorageStopped()) return;
    savedArticleForCurrentPage = response;
    renderSavePageButton();
  } catch (error) {
    logger.error("Error checking article:", error);
  }
}

async function handleSavePageClick(): Promise<void> {
  if (isStorageStopped() || !currentTab?.url || !savePageButton) return;
  if (cachedArticles === undefined && isSavingOrDeleting) return;
  const url = currentTab.url.trim();
  if (!url || !isValidHttpUrl(url)) {
    logger.warn("Cannot save article: invalid or non-HTTP(S) URL", currentTab.url);
    return;
  }
  const title = (currentTab.title || "").trim();

  // Optimistic local-cache path: flip button & list immediately, reconcile in background.
  if (cachedArticles !== undefined) {
    dismissErrorBanner();
    if (savedArticleForCurrentPage) {
      const removedArticle = savedArticleForCurrentPage;
      const savedId = removedArticle.id;
      const savedIdStr = String(savedId);
      const isValidSavedId =
        typeof savedId === "number"
          ? savedId >= 0
          : typeof savedId === "string" && savedId.length > 0;
      if (!isValidSavedId) {
        logger.error("Invalid article ID:", savedId);
        return;
      }

      const pendingLocal = pendingLocalSaves.get(savedIdStr);
      savedArticleForCurrentPage = undefined;
      cachedArticles = cachedArticles.filter((a) => String(a.id) !== savedIdStr);
      invalidateHaystacks();
      renderSavePageButton();
      renderFromLocalCache();
      announce("Page removed.");

      if (pendingLocal) {
        pendingLocal.cancelled = true;
        return;
      }

      try {
        await sendBackgroundMessage({
          type: "deleteArticle",
          payload: { articleId: savedId },
        });
      } catch (error) {
        logger.error("Error deleting article:", error);
        if (isStorageStopped()) return;
        if (cachedArticles && !cachedArticles.some((a) => String(a.id) === savedIdStr)) {
          cachedArticles = sortArticlesDesc([removedArticle, ...cachedArticles]);
          invalidateHaystacks();
        }
        syncCurrentTabSavedFromCache();
        renderFromLocalCache();
        const { text, needsSettings } = errorMessageFor(
          error,
          "Failed to delete article. Please try again.",
        );
        showRollbackBanner(text, needsSettings);
      }
      return;
    }

    const localId = `local-pending:${++localPendingSeq}`;
    const optimisticArticle: Article = {
      id: localId,
      title: title || url,
      url,
      created_at: new Date().toISOString(),
    };
    const tracker = { cancelled: false };
    pendingLocalSaves.set(localId, tracker);

    savedArticleForCurrentPage = optimisticArticle;
    cachedArticles = [optimisticArticle, ...cachedArticles];
    invalidateHaystacks();
    renderSavePageButton();
    renderFromLocalCache();
    announce("Page saved.");

    try {
      const bgArticle = await sendBackgroundMessage<Article>({
        type: "saveArticle",
        payload: { url, title },
      });
      pendingLocalSaves.delete(localId);
      if (isStorageStopped()) return;
      if (tracker.cancelled) {
        if (bgArticle?.id !== undefined) {
          void sendBackgroundMessage({
            type: "deleteArticle",
            payload: { articleId: bgArticle.id },
          }).catch((cleanupError) => logger.error("Cancelled save cleanup failed:", cleanupError));
        }
        return;
      }
      if (bgArticle && cachedArticles) {
        const idx = cachedArticles.findIndex((a) => String(a.id) === localId);
        if (idx >= 0) {
          cachedArticles[idx] = bgArticle;
          invalidateHaystacks();
        }
        if (savedArticleForCurrentPage && String(savedArticleForCurrentPage.id) === localId) {
          savedArticleForCurrentPage = bgArticle;
        }
        const btn = articlesContainer?.querySelector<HTMLButtonElement>(
          `.delete-button[data-article-id="${localId}"]`,
        );
        if (btn) btn.dataset.articleId = String(bgArticle.id);
      }
    } catch (error) {
      pendingLocalSaves.delete(localId);
      logger.error("Error saving article:", error);
      if (isStorageStopped() || tracker.cancelled) return;
      if (cachedArticles) {
        cachedArticles = cachedArticles.filter((a) => String(a.id) !== localId);
        invalidateHaystacks();
      }
      syncCurrentTabSavedFromCache();
      renderFromLocalCache();
      const { text, needsSettings } = errorMessageFor(
        error,
        "Failed to save article. Please try again.",
      );
      showRollbackBanner(text, needsSettings);
    }
    return;
  }

  // Fallback path when running without local cache snapshot.
  isSavingOrDeleting = true;
  savePageButton.disabled = true;
  savePageButton.classList.add("is-busy");
  savePageButton.setAttribute("aria-busy", "true");
  const wasSaved = Boolean(savedArticleForCurrentPage);
  try {
    if (savedArticleForCurrentPage) {
      const savedId = savedArticleForCurrentPage.id;
      const isValidSavedId =
        typeof savedId === "number"
          ? savedId >= 0
          : typeof savedId === "string" && savedId.length > 0;
      if (!isValidSavedId) {
        logger.error("Invalid article ID:", savedId);
        return;
      }
      await sendBackgroundMessage({
        type: "deleteArticle",
        payload: { articleId: savedId },
      });
      logger.debug("Article deleted, reloading list and button state");
      await updateSavePageButtonState();
      const reloaded = await loadRecentArticles();
      if (reloaded) announce("Page removed.");
    } else {
      await sendBackgroundMessage({
        type: "saveArticle",
        payload: { url, title },
      });
      logger.debug("Article saved, reloading list and button state");
      await updateSavePageButtonState();
      const reloaded = await loadRecentArticles();
      if (reloaded) announce("Page saved.");
    }
  } catch (error) {
    logger.error("Error saving/deleting article:", error);
    const action = wasSaved ? "delete" : "save";
    const { text, needsSettings } = errorMessageFor(
      error,
      `Failed to ${action} article. Please try again.`,
    );
    showError(text, needsSettings);
  } finally {
    isSavingOrDeleting = false;
    const currentUrl = currentTab?.url?.trim();
    savePageButton.disabled = isStorageStopped() || !currentUrl || !isValidHttpUrl(currentUrl);
    savePageButton.classList.remove("is-busy");
    savePageButton.setAttribute("aria-busy", "false");
  }
}

document.addEventListener("DOMContentLoaded", initializePopup);
