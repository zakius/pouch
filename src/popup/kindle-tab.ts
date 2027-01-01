import type { Article } from "../types/common";

// Opera closes its toolbar popup when it presents a host permission prompt.
// Hand off just the selection to a Pouch tab. Never put article data, account
// details or a reusable send command in the URL or in persistent storage.
const SESSION_KEY = "kindleImageSelection";

interface ImageSelection {
  tabId: number;
  expires: number;
  owner: string;
  id: string;
  collection: boolean;
  ids: string[];
}

export async function openImageTab(
  owner: string,
  id: string,
  articles: readonly Article[],
  collection: boolean,
) {
  // Keep the toolbar open until storage is ready. Both the toolbar and tab
  // must use the exact popup URL checked by the background worker.
  const { id: tabId } = await browser.tabs.create({ active: false, url: "about:blank" });
  if (tabId === undefined) throw new Error("Missing tab ID");
  const selection: ImageSelection = {
    tabId,
    expires: Date.now() + 60_000,
    owner,
    id,
    collection,
    ids: articles.map((article) => String(article.id)),
  };
  try {
    await browser.storage.session.set({ [SESSION_KEY]: selection });
    await browser.tabs.update(tabId, {
      active: true,
      url: browser.runtime.getURL("popup/popup.html"),
    });
  } catch (error) {
    await browser.tabs.remove(tabId).catch(() => {});
    throw error;
  }
}

export async function takeImageSelection(owner: string, id: string, articles: readonly Article[]) {
  const tab = await browser.tabs.getCurrent();
  if (tab?.id === undefined) return;
  const data = await browser.storage.session.get(SESSION_KEY);
  const request = data[SESSION_KEY] as ImageSelection | undefined;
  if (!request || request.tabId !== tab.id) return;
  await browser.storage.session.remove(SESSION_KEY);
  if (id !== request.id || owner !== request.owner || Date.now() > request.expires) return null;
  const ids = new Set(request.ids);
  const selected = articles.filter((article) => ids.has(String(article.id)));
  if (!selected.length || selected.length !== request.ids.length) return null;
  return { selected, collection: request.collection };
}
