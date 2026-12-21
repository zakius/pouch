import type { Article } from "../../types/common";

export interface SavingArticle {
  /** A replay with an unknown original folder must never target a replacement tree. */
  bookmarkFolderId?: string | null;
  url: string;
  title: string;
  /** True for unvisited hyperlinks (e.g. context-menu "Save link") where the server should follow redirects. */
  resolveFinalUrl?: boolean;
}

export type SyncMode = "overwrite" | "update";

export interface SyncResult {
  bookmarkFolderId?: string;
  articles: Article[];
  /**
   * The server's clock at the first response. The next incremental sync starts there: a fast
   * client clock would skip articles saved in between.
   */
  serverTime?: string;
  /** Moved or archived records can confirm a pending save without belonging in the list. */
  outsideHome?: Article[];
  mode: SyncMode;
  /** Article IDs deleted or removed from the synced list since the last sync (applied in "update" mode). */
  deletedIds?: Array<number | string>;
  metadata?: {
    totalFetched?: number;
    totalProcessed?: number;
    lastSyncTimestamp?: string;
    apiVersion?: string;
    syncDecision?: {
      reason: string;
      wasFullSync: boolean;
      timeSinceLastFullSync?: number;
      isBrowserIdle?: boolean;
    };
  };
}

export interface SyncOptions {
  mode?: SyncMode;
  forceRefresh?: boolean;
  lastSyncTimestamp?: string;
  lastFullSyncTimestamp?: number;
  isBrowserIdle?: boolean;
  maxKnownNumericId?: number;
}
