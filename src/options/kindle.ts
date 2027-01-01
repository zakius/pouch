import * as v from "valibot";
import { IS_CHROMIUM } from "../utils/chromium";
import { pruneBackendPermissions } from "../utils/backend-permissions";
import { getSettings } from "../utils/settings";
import {
  KINDLE_PERMISSION,
  SCRIPT_PERMISSION,
  kindleAddress,
  scriptProperty,
  scriptSecret,
  scriptUrl,
  type KindleReply,
} from "../utils/kindle";
import { isStorageStopped, showStorageDiagnostic } from "../utils/storage-diagnostics-ui";

export async function initializeKindle(): Promise<(() => Promise<void>) | undefined> {
  const section = document.getElementById("kindle");
  if (!section) return;
  const windows = IS_CHROMIUM && (await browser.runtime.getPlatformInfo()).os === "win";
  const methodGroup = document.getElementById("kindle-method-group");
  const method = document.querySelector<HTMLSelectElement>("#kindle-method");
  const native = document.getElementById("kindle-native");
  const script = document.getElementById("kindle-script");
  const url = document.querySelector<HTMLInputElement>("#script-url");
  const property = document.querySelector<HTMLInputElement>("#script-property");
  const secret = document.querySelector<HTMLInputElement>("#script-key");
  const generate = document.querySelector<HTMLButtonElement>("#generate-key");
  const reveal = document.querySelector<HTMLButtonElement>("#show-key");
  const pair = document.querySelector<HTMLButtonElement>("#connect-script");
  const restore = document.querySelector<HTMLButtonElement>("#restore-script");
  const address = document.querySelector<HTMLInputElement>("#kindle-address");
  const enable = document.querySelector<HTMLButtonElement>("#enable-helper");
  const reload = document.querySelector<HTMLButtonElement>("#reload-pouch");
  const connect = document.querySelector<HTMLButtonElement>("#connect-gmail");
  const disconnect = document.querySelector<HTMLButtonElement>("#disconnect-gmail");
  const status = document.getElementById("kindle-status");
  if (
    !address ||
    !enable ||
    !reload ||
    !connect ||
    !disconnect ||
    !method ||
    !methodGroup ||
    !native ||
    !script ||
    !url ||
    !property ||
    !secret ||
    !generate ||
    !reveal ||
    !pair ||
    !restore
  )
    return;
  section.hidden = false;
  methodGroup.hidden = !windows;
  method.value = "script";
  let state: KindleReply = {};
  let allowed = false;
  let scriptAllowed = false;
  let busy = false;

  function show(text: string, error = false) {
    if (!status || isStorageStopped()) return;
    status.textContent = text;
    status.className = error ? "error" : "";
  }

  const toggleKey = (visible: boolean) => {
    secret.type = visible ? "text" : "password";
    reveal.textContent = visible ? "Hide key" : "Show key";
    if (visible) secret.select();
  };
  const clearScript = () => {
    secret.value = property.value = url.value = "";
    toggleKey(false);
  };
  const render = () => {
    if (isStorageStopped()) return;
    const usingScript = method.value === "script";
    method.disabled = busy || !!state.connected;
    native.hidden = usingScript;
    script.hidden = !usingScript || !!state.connected;
    pair.hidden = script.hidden;
    for (const control of [url, property, secret, generate, reveal, pair])
      control.disabled = busy || !state.owner || !!state.connected;
    restore.hidden = !state.script || scriptAllowed;
    restore.disabled = busy;
    const ready = allowed && state.helperReady;
    enable.hidden = usingScript || allowed;
    enable.disabled = busy || (!state.owner && !state.connected);
    reload.hidden = usingScript || !allowed || !!state.helperReady;
    address.disabled = usingScript || busy || !!state.connected || !state.owner || !ready;
    connect.hidden = usingScript || !!state.connected || !ready;
    connect.disabled = address.disabled;
    disconnect.hidden = !state.connected || (!usingScript && !ready);
    disconnect.disabled = busy;
    if (state.connected) address.value = state.recipient ?? "";
    if (!restore.hidden)
      show("Site access was removed. Allow access to restore sending, or disconnect locally.");
    else if (!reload.hidden)
      show(
        "Save any changes, then reload Pouch to activate the permission. Reopen Settings to continue.",
      );
    else if (!usingScript && !allowed && (state.owner || state.connected))
      show("Allow Pouch to communicate with the Windows helper to manage Gmail access.");
    else if (state.script && state.sender)
      show(
        `Connected as ${state.sender} → ${state.recipient}. Disconnect removes the ${state.property} key from Apps Script.`,
      );
    else if (state.sender)
      show(`Connected as ${state.sender}. Disconnect to change accounts or recipients.`);
    else if (state.connected)
      show("Connected for another Pouch account. Disconnect before switching.");
    else if (!state.owner)
      show("Save a service that keeps local article copies to enable Kindle delivery.");
    else show("This connection applies to the saved Pouch account in this browser profile.");
  };

  const refresh = async () => {
    if (busy || isStorageStopped()) return;
    const [reply, granted, sites] = await Promise.all([
      browser.runtime.sendMessage({ type: "getKindleStatus" }) as Promise<KindleReply>,
      windows && browser.permissions.contains(KINDLE_PERMISSION),
      browser.permissions.contains(SCRIPT_PERMISSION),
    ]);
    if (showStorageDiagnostic(reply) || isStorageStopped()) return;
    if (!reply?.success) {
      show(reply?.error ?? "Cannot read Kindle settings. Reopen Settings.", true);
      return;
    }
    if (reply.connected || reply.owner !== state.owner) clearScript();
    if (reply.connected) method.value = reply.script ? "script" : "native";
    // On first load after granting Native Messaging, resume the Windows setup.
    else if (granted && state.connected === undefined) method.value = "native";
    state = reply;
    allowed = granted;
    scriptAllowed = sites;
    render();
  };

  const change = async (link: boolean) => {
    if (busy || isStorageStopped()) return;
    const recipient = address.value.trim().replace(/@kindle\.com$/i, "@kindle.com");
    if (link && !v.is(kindleAddress, recipient)) {
      show("Enter one valid @kindle.com address.", true);
      address.focus();
      return;
    }
    busy = true;
    render();
    show(link ? "Complete sign-in in your browser…" : "Disconnecting…");
    let reply: KindleReply = {};
    try {
      reply = (await browser.runtime.sendMessage(
        link
          ? { type: "connectKindle", payload: { owner: state.owner, recipient } }
          : { type: "disconnectKindle", payload: { id: state.id } },
      )) as KindleReply;
      if (showStorageDiagnostic(reply) || isStorageStopped()) return;
      if (!link && reply.success) {
        if (!state.script) await browser.permissions.remove(KINDLE_PERMISSION).catch(() => false);
        // Release image sites, preserving the saved backend and any all-sites grant.
        await getSettings()
          .then(pruneBackendPermissions)
          .catch(() => {});
      }
    } catch {
      reply = {
        error: "Could not update Gmail access. Reopen Settings and check the connection.",
      };
    } finally {
      busy = false;
      render();
    }
    if (reply.success) {
      if (!link) address.value = "";
      await refresh().catch(() => show("Reopen Settings to check the connection.", true));
    }
    if (reply.warning) show(reply.warning);
    if (reply.error) show(reply.error, true);
  };
  method.addEventListener("change", () => {
    clearScript();
    render();
  });
  generate.addEventListener("click", () => {
    if (!property.value.trim())
      property.value = `POUCH_${crypto.getRandomValues(new Uint8Array(6)).toHex()}`;
    secret.value = crypto.getRandomValues(new Uint8Array(32)).toHex();
    toggleKey(true);
  });
  reveal.addEventListener("click", () => toggleKey(secret.type === "password"));
  const connectScript = async (restoreOnly: boolean) => {
    if (busy || isStorageStopped()) return;
    const config = { url: url.value.trim(), property: property.value.trim() };
    const key = secret.value.trim();
    if (!restoreOnly) {
      if (!v.is(scriptUrl, config.url)) {
        show("Use your Apps Script web app URL ending in /exec.", true);
        url.focus();
        return;
      }
      if (!v.is(scriptProperty, config.property) || !v.is(scriptSecret, key)) {
        show(
          "Generate a key or enter a POUCH_ property name and its 64-character lowercase hex key.",
          true,
        );
        return;
      }
    }
    busy = true;
    toggleKey(false);
    render();
    show("Checking Apps Script access…");
    let error: string | undefined;
    try {
      // Firefox needs permissions.request directly in the click handler.
      if (!(await browser.permissions.request(SCRIPT_PERMISSION))) {
        error = "Permission denied. Apps Script needs access to both Google sites.";
      } else if (!restoreOnly && !isStorageStopped()) {
        const reply = (await browser.runtime.sendMessage({
          type: "connectKindleScript",
          payload: { owner: state.owner, config, secret: key },
        })) as KindleReply;
        if (showStorageDiagnostic(reply)) return;
        if (reply?.success) clearScript();
        else error = reply?.error ?? "Could not connect Apps Script.";
      }
    } catch {
      error = "Could not check Apps Script. Reopen Settings to check the connection.";
    } finally {
      busy = false;
      await refresh().catch(() => show("Reopen Settings to check the connection.", true));
      if (error) show(error, true);
    }
  };
  pair.addEventListener("click", () => connectScript(false));
  restore.addEventListener("click", () => connectScript(true));
  enable.addEventListener("click", async () => {
    try {
      if (await browser.permissions.request(KINDLE_PERMISSION)) await refresh();
      else show("Permission denied. Kindle delivery is disabled.", true);
    } catch {
      show("Could not enable the Windows helper. Reopen Settings and try again.", true);
    }
  });
  // A running MV3 worker may keep its original API bindings after an optional grant.
  reload.addEventListener("click", () => browser.runtime.reload());
  connect.addEventListener("click", () => change(true));
  disconnect.addEventListener("click", () => change(false));
  await refresh();
  return refresh;
}
