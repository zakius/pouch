import type { Article } from "../types/common";

export function articleContentUrls(article: Article): string[] {
  return [article.url, article.givenUrl, article.canonicalUrl, article.canonicalGivenUrl].filter(
    (url): url is string => typeof url === "string" && url.length > 0,
  );
}

export function articleHasEpub(article: Article, keys: ReadonlySet<string> | undefined): boolean {
  return !!keys && articleContentUrls(article).some((url) => keys.has(url));
}

/** One selection per popup and account. Keep metadata to identify items lost during a sync. */
export class EpubSelection {
  private readonly articles = new Map<string, Article>();
  exporting = false;

  constructor(readonly owner: string) {}

  get size(): number {
    return this.articles.size;
  }

  has(article: Article): boolean {
    return this.articles.has(String(article.id));
  }

  set(article: Article, checked: boolean): void {
    if (checked) this.articles.set(String(article.id), article);
    else this.articles.delete(String(article.id));
  }

  addResults(results: readonly Article[], keys: ReadonlySet<string>): void {
    for (const article of results) {
      if (articleHasEpub(article, keys)) this.set(article, true);
    }
  }

  clear(): void {
    this.articles.clear();
  }

  reconcile(previousId: string, article: Article): void {
    if (this.articles.delete(previousId)) this.set(article, true);
  }

  /** Iterate the full sorted list, irrespective of the current filter and click order. */
  ordered(all: readonly Article[]): { selected: Article[]; missing: Article[] } {
    const remaining = new Map(this.articles);
    const selected = all.filter((article) => remaining.delete(String(article.id)));
    return { selected, missing: [...remaining.values()] };
  }
}
