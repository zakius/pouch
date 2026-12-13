import { loadStoredArticles } from "../../src/background/article-changes";
import type { AccountStorageKeys } from "../../src/background/articles-repository";
import type { Article } from "../../src/types/common";

/** The articles an account's stored snapshot and change log describe. */
export function storedArticles(
  storage: Record<string, unknown>,
  keys: Pick<AccountStorageKeys, "articles" | "articleChanges">,
): Article[] {
  return loadStoredArticles(storage[keys.articles], storage[keys.articleChanges]).articles;
}
