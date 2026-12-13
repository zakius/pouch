import type { Article } from "../types/common";

/** Articles per popup page. The preview holds exactly the first page. */
export const POPUP_PAGE_SIZE = 10;

/**
 * storage.local key of the popup's first page. The background writes it with every article or
 * pending-save change, so a popup opened while Chromium's service worker is stopped can draw its
 * first page without waiting for the worker to wake and read the whole article list.
 */
export const POPUP_PREVIEW_KEY = "popupPreview";

export interface PopupPreview {
  /** The articles storage key of the account it was built from. */
  readonly account: string;
  /** Newest first, as the popup sorts them. */
  readonly articles: Article[];
  readonly total: number;
  /** Pending-save statuses of the previewed articles. */
  readonly pendingSaves: Record<string, { needsAttention: boolean; lastError?: string }>;
}

/** The newest POPUP_PAGE_SIZE articles, in the order a stable newest-first sort gives. */
export function newestArticles(articles: readonly Article[]): Article[] {
  const top: Article[] = [];
  for (const article of articles) {
    let at = top.length;
    // Ties keep array order, as in the stable sort.
    while (at > 0 && top[at - 1].created_at < article.created_at) at--;
    if (at < POPUP_PAGE_SIZE) {
      top.splice(at, 0, article);
      if (top.length > POPUP_PAGE_SIZE) top.pop();
    }
  }
  return top;
}

export function isPopupPreview(value: unknown): value is PopupPreview {
  if (typeof value !== "object" || value === null) return false;
  const preview = value as Partial<PopupPreview>;
  return (
    typeof preview.account === "string" &&
    Array.isArray(preview.articles) &&
    typeof preview.total === "number" &&
    typeof preview.pendingSaves === "object" &&
    preview.pendingSaves !== null
  );
}
