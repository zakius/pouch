import type { Article } from "../types/common";
import {
  checkContentOwner,
  readExportContent,
  type StoredArticleContent,
} from "../utils/content-store";
import { buildEpubCollection, epubCollectionNames } from "../utils/epub";
import { buildKindleBook, type KindlePreparation } from "./epub-images";
import { articleContentUrls, type EpubSelection } from "./epub-selection";

export function downloadEpub(bytes: Uint8Array<ArrayBuffer>, fileName: string): void {
  const blob = new Blob([bytes], { type: "application/epub+zip" });
  const objectUrl = URL.createObjectURL(blob);
  try {
    // An anchor download needs no downloads permission or persistent background page.
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = fileName;
    link.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
  }
}

type ExportResult =
  | { missing: Article[]; unavailableUrls: string[] }
  | { bytes: Uint8Array<ArrayBuffer>; fileName: string; omittedImages?: boolean };

export async function prepareEpubCollection(
  selection: EpubSelection,
  articles: readonly Article[],
  kindle?: KindlePreparation,
): Promise<ExportResult> {
  const { selected, missing } = selection.ordered(articles);
  const copies = await readExportContent(selection.owner, selected.map(articleContentUrls));
  // An entry removed from the list can still share a readable copy with another
  // entry. Only invalidate URLs that actually failed the content lookup.
  const unavailableUrls: string[] = [];
  const seen = new Set<string>();
  const records: StoredArticleContent[] = [];
  for (const [index, article] of selected.entries()) {
    const copy = copies[index];
    if (!copy || (!copy.html.trim() && !copy.text.trim())) {
      missing.push(article);
      unavailableUrls.push(...articleContentUrls(article));
      continue;
    }
    // Different saved entries can point to the same primary record via URL aliases.
    if (seen.has(copy.url)) continue;
    seen.add(copy.url);
    records.push({ ...copy, title: copy.title?.trim() || article.title?.trim() || copy.url });
  }
  if (missing.length) {
    await checkContentOwner(selection.owner);
    return { missing, unavailableUrls };
  }

  const createdAt = new Date();
  const { title, fileName } = epubCollectionNames(createdAt);
  const book = kindle
    ? await buildKindleBook(
        records,
        (images) => buildEpubCollection(records, { title, createdAt, images }),
        kindle,
      )
    : { bytes: buildEpubCollection(records, { title, createdAt }) };
  await checkContentOwner(selection.owner);
  return { ...book, fileName };
}
