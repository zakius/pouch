import { type QuickActionStateMessage, POUCH_ID } from "../utils/chromium";

let fatalError: string | undefined;
let generation = 0;
const pageStates = new Map<number, { saved: boolean; title?: string }>();

// Like Firefox's page action: off until Pouch reports a page it can save.
const initiallyDisabled = browser.action.disable();

/**
 * Applies `tabId`'s state, or the fatal state and then every state reported since. Chromium
 * clears a tab's action on navigation, so reapplying other tabs' states would revive stale ones;
 * only a fatal stop, which clears them, needs its late per-tab calls undone.
 */
async function render(tabId?: number): Promise<void> {
  await initiallyDisabled;
  for (;;) {
    const currentGeneration = generation;
    const error = fatalError;
    const tabState = tabId === undefined ? undefined : pageStates.get(tabId);
    const states =
      tabId === undefined ? new Map(pageStates) : new Map(tabState ? [[tabId, tabState]] : []);

    // Wave 1: global defaults in parallel (must precede per-tab enable/title).
    const tabsPromise = error ? browser.tabs.query({}).catch(() => []) : Promise.resolve([]);
    await Promise.all([
      browser.action.disable().catch(() => {}),
      browser.action.setBadgeText({ text: error ? "!" : "" }).catch(() => {}),
      browser.action.setTitle({ title: error ?? "Save to Pouch" }).catch(() => {}),
      tabsPromise,
    ]);
    if (generation !== currentGeneration) continue;

    // Wave 2: per-tab updates in parallel.
    const perTabUpdates: Promise<void>[] = [];
    if (error) {
      for (const tab of await tabsPromise) {
        if (tab.id === undefined) continue;
        const id = tab.id;
        perTabUpdates.push(
          browser.action.disable(id).catch(() => {}),
          browser.action.setTitle({ tabId: id, title: error }).catch(() => {}),
        );
      }
    } else {
      for (const [id, { saved, title }] of states) {
        const icon = `icons/${saved ? "saved" : "unsaved"}`;
        perTabUpdates.push(
          browser.action
            .setIcon({ tabId: id, path: { 16: `${icon}-16.png`, 32: `${icon}-32.png` } })
            .catch(() => {}),
          browser.action
            .setTitle({
              tabId: id,
              title: title ?? (saved ? "Article saved" : "Save to Pouch"),
            })
            .catch(() => {}),
          browser.action.enable(id).catch(() => {}),
        );
      }
    }
    if (perTabUpdates.length > 0) {
      await Promise.all(perTabUpdates);
    }
    // Browser calls already dispatched can finish after a state change in either direction.
    if (generation === currentGeneration) return;
  }
}

const DOUBLE_CLICK_MS = 500;
/** The latest unsettled click of each tab. */
const inFlightTabs = new Map<number, symbol>();
/** Pouch has taken the click by now, so its own double-click window ends no later than this. */
const releaseClickSoon = (tabId: number, click: symbol) => {
  setTimeout(() => {
    if (inFlightTabs.get(tabId) === click) inFlightTabs.delete(tabId);
  }, DOUBLE_CLICK_MS);
};

browser.action.onClicked.addListener((tab) => {
  if (fatalError) return;
  if (tab.id !== undefined) {
    const tabId = tab.id;
    // Pouch ignores the second click of a double click, so the icon must not flip for it either.
    if (inFlightTabs.has(tabId)) return;
    const click = Symbol();
    inFlightTabs.set(tabId, click);
    const previous = pageStates.get(tabId);
    if (previous) {
      // Optimistically toggle icon/title on click; Pouch's pageState confirms or rolls back.
      pageStates.set(tabId, { saved: !previous.saved });
      generation++;
      void render(tabId);
    }
    const currentGeneration = generation;
    browser.runtime
      .sendMessage(POUCH_ID, { type: "togglePage", tabId })
      .catch(() => {
        if (fatalError || generation !== currentGeneration) return;
        pageStates.set(tabId, { saved: false, title: "Pouch isn't installed" });
        generation++;
        void render(tabId);
      })
      .finally(() => {
        releaseClickSoon(tabId, click);
      });
  }
});

async function handleExternalMessage(message: QuickActionStateMessage): Promise<void> {
  if (message?.type === "fatalStorage") {
    fatalError = message.error;
    pageStates.clear();
    generation++;
    await render();
    return;
  }
  if (message?.type !== "pageState") return;
  const currentGeneration = generation;
  if (fatalError) {
    // A new Pouch worker health-checks storage before returning a null diagnostic.
    const diagnostic: unknown = await browser.runtime
      .sendMessage(POUCH_ID, { type: "getStorageDiagnostic" })
      .catch(() => undefined);
    if (diagnostic !== null || generation !== currentGeneration) return;
    fatalError = undefined;
  }
  // Pouch's answer to the click itself waits for the server.
  const click = inFlightTabs.get(message.tabId);
  if (click) releaseClickSoon(message.tabId, click);
  pageStates.set(message.tabId, { saved: message.saved });
  generation++;
  await render(message.tabId);
}

browser.runtime.onMessageExternal.addListener(
  (
    message: QuickActionStateMessage,
    sender: browser.runtime.MessageSender,
    sendResponse: (response?: unknown) => void,
  ): boolean | undefined => {
    if (sender.id !== POUCH_ID) return undefined;
    void handleExternalMessage(message).then(
      () => sendResponse(undefined),
      () => sendResponse(undefined),
    );
    return true;
  },
);
browser.tabs.onRemoved.addListener((tabId) => {
  pageStates.delete(tabId);
  inFlightTabs.delete(tabId);
  generation++;
});

function requestRefreshUi(): void {
  // Pouch may have started first: ask it for the active tab's state.
  void browser.runtime.sendMessage(POUCH_ID, { type: "refreshUi" }).catch(() => {});
}

browser.runtime.onInstalled?.addListener(requestRefreshUi);
browser.runtime.onStartup?.addListener(requestRefreshUi);
