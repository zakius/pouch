import type { Article } from "../types/common";
import { logger } from "../utils/logger";

/**
 * Stored articles are a snapshot (`articles:<account>`, an Article[] as before) plus a short log of
 * changes made since (`articleChanges:<account>`). A save or remove then writes a few hundred bytes
 * instead of rewriting the whole list (~850 KB with 3000 articles). When the log grows past its
 * limits, or one change replaces most of the list (a sync), the next write stores a new snapshot
 * and an empty log in the same storage.local.set.
 */
export interface ArticleChanges {
  /** Identifies the snapshot the splices apply to. A snapshot written without the log, e.g. by an
   * older Pouch, no longer matches, and the log is then ignored. */
  readonly base: SnapshotMark;
  /** Array.prototype.splice arguments, applied in order. */
  readonly splices: readonly Splice[];
}

export type Splice = readonly [start: number, deleteCount: number, items: readonly Article[]];

interface SnapshotMark {
  readonly length: number;
  /** FNV-1a hash of the article ids in order. */
  readonly ids: number;
}

const MAX_SPLICES = 100;
const MAX_LOGGED_ARTICLES = 100;

export function sameArticle(x: Article, y: Article): boolean {
  return (
    x.id === y.id &&
    x.url === y.url &&
    x.givenUrl === y.givenUrl &&
    x.canonicalUrl === y.canonicalUrl &&
    x.canonicalGivenUrl === y.canonicalGivenUrl &&
    x.title === y.title &&
    x.created_at === y.created_at &&
    Boolean(x.excludeFromReconciliation) === Boolean(y.excludeFromReconciliation)
  );
}

function markOf(articles: readonly Article[]): SnapshotMark {
  let hash = 0x811c9dc5;
  for (const article of articles) {
    const id = `${article.id}\n`;
    for (let i = 0; i < id.length; i++) {
      hash ^= id.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
  }
  return { length: articles.length, ids: hash >>> 0 };
}

export function emptyChanges(snapshot: readonly Article[]): ArticleChanges {
  return { base: markOf(snapshot), splices: [] };
}

/** The one splice that turns prev into next: everything between their common prefix and suffix. */
function spliceBetween(prev: readonly Article[], next: readonly Article[]): Splice {
  const shorter = Math.min(prev.length, next.length);
  let start = 0;
  while (start < shorter && sameArticle(prev[start], next[start])) start++;
  let end = 0;
  while (
    end < shorter - start &&
    sameArticle(prev[prev.length - 1 - end], next[next.length - 1 - end])
  )
    end++;
  return [start, prev.length - start - end, next.slice(start, next.length - end)];
}

/** The log with the change from prev to next appended, or undefined if a new snapshot is due. */
export function appendChange(
  changes: ArticleChanges,
  prev: readonly Article[],
  next: readonly Article[],
): ArticleChanges | undefined {
  const splice = spliceBetween(prev, next);
  // Removed articles count too: the snapshot still holds them until the next one replaces it.
  let logged = splice[1] + splice[2].length;
  for (const [, deleteCount, items] of changes.splices) logged += deleteCount + items.length;
  if (changes.splices.length >= MAX_SPLICES || logged > MAX_LOGGED_ARTICLES) return undefined;
  return { base: changes.base, splices: [...changes.splices, splice] };
}

function isChanges(value: unknown): value is ArticleChanges {
  if (typeof value !== "object" || value === null) return false;
  const changes = value as Partial<ArticleChanges>;
  return (
    typeof changes.base === "object" &&
    changes.base !== null &&
    Array.isArray(changes.splices) &&
    changes.splices.every(
      (s) =>
        Array.isArray(s) && Number.isInteger(s[0]) && Number.isInteger(s[1]) && Array.isArray(s[2]),
    )
  );
}

/**
 * The articles a stored snapshot and log describe, and the log to extend. A missing snapshot gives
 * no log, so the first write stores one.
 */
export function loadStoredArticles(
  storedSnapshot: unknown,
  storedChanges: unknown,
): { articles: Article[]; changes: ArticleChanges | undefined } {
  if (!Array.isArray(storedSnapshot)) return { articles: [], changes: undefined };
  const snapshot = storedSnapshot as Article[];
  const mark = markOf(snapshot);
  if (!isChanges(storedChanges)) return { articles: snapshot, changes: emptyChanges(snapshot) };
  if (storedChanges.base.length !== mark.length || storedChanges.base.ids !== mark.ids) {
    logger.warn("Ignoring stored article changes made to a different snapshot");
    return { articles: snapshot, changes: emptyChanges(snapshot) };
  }
  const articles = snapshot.slice();
  for (const [start, deleteCount, items] of storedChanges.splices) {
    articles.splice(start, deleteCount, ...items);
  }
  return { articles, changes: storedChanges };
}
