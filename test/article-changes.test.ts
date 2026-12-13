import { afterEach, expect, test } from "bun:test";
import { Effect } from "effect";
import {
  appendChange,
  emptyChanges,
  loadStoredArticles,
  type ArticleChanges,
} from "../src/background/article-changes";
import { ArticlesRepository, getAccountStorageKeys } from "../src/background/articles-repository";
import { runOperation } from "../src/background/api/effect-adapter";
import type { Article } from "../src/types/common";
import { DEFAULT_SETTINGS } from "../src/utils/settings";
import { storedArticles } from "./helpers/stored-articles";

const originalBrowser = Object.getOwnPropertyDescriptor(globalThis, "browser");

afterEach(() => {
  if (originalBrowser) Object.defineProperty(globalThis, "browser", originalBrowser);
  else Reflect.deleteProperty(globalThis, "browser");
});

let seq = 0;
function article(title = "t"): Article {
  seq++;
  return { id: seq, url: `https://example.com/${seq}`, title, created_at: `2026-01-${seq}` };
}

/** Stores next the way commit does: a log entry, or a new snapshot when the log is full. */
function store(
  disk: { snapshot: Article[]; changes: ArticleChanges },
  prev: Article[],
  next: Article[],
) {
  const changes = appendChange(disk.changes, prev, next);
  if (changes) disk.changes = changes;
  else {
    disk.snapshot = next;
    disk.changes = emptyChanges(next);
  }
}

test("snapshot plus change log always reads back as the articles in memory", () => {
  let random = 1;
  const rand = (n: number) => {
    random = (random * 1103515245 + 12345) % 2 ** 31;
    return random % n;
  };
  let articles = Array.from({ length: 40 }, () => article());
  const disk = { snapshot: articles, changes: emptyChanges(articles) };
  let snapshots = 0;
  for (let step = 0; step < 2000; step++) {
    const prev = articles;
    const next = [...prev];
    const op = rand(6);
    if (op === 0 || next.length === 0) next.unshift(article());
    else if (op === 1) next.splice(rand(next.length), 1);
    else if (op === 2) next[rand(next.length)] = { ...next[rand(next.length)], title: `r${step}` };
    else if (op === 3) next.splice(rand(next.length), 0, article(), article());
    else if (op === 4) next.reverse();
    else next.splice(rand(next.length), 3);
    const before = disk.snapshot;
    store(disk, prev, next);
    if (disk.snapshot !== before) snapshots++;
    articles = next;
    expect(loadStoredArticles(disk.snapshot, disk.changes).articles).toEqual(articles);
  }
  expect(snapshots).toBeGreaterThan(10);
  expect(snapshots).toBeLessThan(1500);
});

test("a change that removes most of the list asks for a new snapshot", () => {
  const prev = Array.from({ length: 150 }, () => article());
  expect(appendChange(emptyChanges(prev), prev, [])).toBeUndefined();
  expect(appendChange(emptyChanges(prev), prev, prev.slice(1))).toBeDefined();
});

test("a log made for a different snapshot is ignored", () => {
  const old = [article(), article(), article()];
  const changes = appendChange(emptyChanges(old), old, [article(), ...old]);
  // An older Pouch rewrote the snapshot without knowing about the log.
  for (const rewritten of [[old[1]], [old[0], article(), old[2]]]) {
    expect(loadStoredArticles(rewritten, changes).articles).toEqual(rewritten);
  }
  expect(loadStoredArticles(undefined, changes)).toEqual({ articles: [], changes: undefined });
});

test("saves and removes write only the change log and survive a restart", async () => {
  const keys = getAccountStorageKeys(DEFAULT_SETTINGS);
  const initial = Array.from({ length: 30 }, () => article());
  const storage: Record<string, unknown> = { [keys.articles]: initial };
  const written: string[][] = [];
  Object.assign(globalThis, {
    browser: {
      storage: {
        local: {
          get: async (names: string[]) =>
            Object.fromEntries(names.filter((k) => k in storage).map((k) => [k, storage[k]])),
          set: async (values: Record<string, unknown>) => {
            written.push(Object.keys(values));
            Object.assign(storage, values);
          },
        },
      },
    },
  });
  const repo = new ArticlesRepository();
  repo.initialize(DEFAULT_SETTINGS);
  /** A local-only articles commit, as sync and mutations make. */
  const commit = (next: (articles: Article[]) => Article[]) =>
    runOperation(
      Reflect.get(repo, "commit").call(
        repo,
        Reflect.get(repo, "account"),
        undefined,
        (articles: Article[]) => Effect.succeed(next(articles)),
      ) as Effect.Effect<void>,
    );
  const added = article("added");
  await commit((a) => [added, ...a]);
  await commit((a) => a.filter((x) => x.id !== initial[3]?.id));
  expect(written.every((keysWritten) => !keysWritten.includes(keys.articles))).toBe(true);
  expect(storage[keys.articles]).toBe(initial);

  const restarted = new ArticlesRepository();
  restarted.initialize(DEFAULT_SETTINGS);
  const expected = [added, ...initial.filter((x) => x.id !== initial[3]?.id)];
  expect(await runOperation(restarted.getAllArticles)).toEqual(expected);
  expect(storedArticles(storage, keys)).toEqual(expected);
});
