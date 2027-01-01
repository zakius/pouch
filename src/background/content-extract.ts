import { Effect } from "effect";
import type { ArticleContent } from "../types/common";
import { IS_CHROMIUM } from "../utils/chromium";

const SCRIPT_FILES = [
  "vendor/Readability.js",
  "vendor/Readability-readerable.js",
  "content/extract.js",
] as const;

type Capture = { pageUrl: string; content: ArticleContent };

const toContent = (value: unknown): Capture | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.html !== "string" || !record.html) return undefined;
  if (typeof record.pageUrl !== "string") return undefined;
  const content: ArticleContent = {
    html: record.html,
    text: typeof record.text === "string" ? record.text : "",
  };
  for (const key of ["title", "byline", "excerpt", "siteName", "lang", "publishedTime"] as const) {
    const field = record[key];
    if (typeof field === "string" && field) content[key] = field;
  }
  return { pageUrl: record.pageUrl, content };
};

interface InjectionResult {
  readonly result?: unknown;
}

interface ScriptingApi {
  executeScript(details: {
    target: { tabId: number };
    files: string[];
  }): Promise<InjectionResult[]>;
}

const extract = async (tabId: number): Promise<Capture | undefined> => {
  if (IS_CHROMIUM) {
    const scripting = (browser as unknown as { scripting?: ScriptingApi }).scripting;
    if (!scripting?.executeScript) return undefined;
    const results = await scripting.executeScript({
      target: { tabId },
      files: [...SCRIPT_FILES],
    });
    return toContent(results[0]?.result);
  }
  // Firefox MV2 injects one file per call; all land in the same isolated world,
  // so Readability's globals are visible to extract.js. tabs.executeScript
  // resolves to the completion values themselves, not { result } objects.
  // Paths without a leading slash resolve relative to background/background.html.
  await browser.tabs.executeScript(tabId, { file: `/${SCRIPT_FILES[0]}` });
  await browser.tabs.executeScript(tabId, { file: `/${SCRIPT_FILES[1]}` });
  const results = (await browser.tabs.executeScript(tabId, {
    file: `/${SCRIPT_FILES[2]}`,
  })) as unknown[] | undefined;
  return toContent(results?.[0]);
};

const EXTRACTION_TIMEOUT_MS = 8_000;

/**
 * Best-effort article extraction from the tab's live DOM. Any failure —
 * chrome:// pages, missing host permission, no article found, a wedged
 * injection — yields undefined and the save proceeds without content.
 * Implemented with Effect.promise so a rejection degrades to undefined
 * rather than failing; the race keeps a hung injection from delaying the
 * durable save commit.
 */
export function captureTab(tabId: number): Promise<Capture | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      resolve(undefined);
    }, EXTRACTION_TIMEOUT_MS);
  });
  // Clearing matters under Node/Bun test runners: a settled race must not
  // leave a pending timer holding the process open.
  return Promise.race([extract(tabId).catch(() => undefined), timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

export const extractArticleContent = (tabId: number): Effect.Effect<Capture | undefined> =>
  Effect.promise(() => captureTab(tabId));
