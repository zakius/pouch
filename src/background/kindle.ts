import * as v from "valibot";
import { checkContentOwner } from "../utils/content-store";
import {
  FatalStorageError,
  getStorageDiagnostic,
  removeLocal,
  reportRemoteOutcome,
  setLocal,
} from "../utils/fatal-storage";
import {
  KINDLE_KEY,
  KINDLE_PERMISSION,
  KINDLE_SIZE_ERROR,
  KINDLE_UNKNOWN,
  SCRIPT_PERMISSION,
  kindleAddress,
  kindleId,
  scriptConfig,
  type KindleReply,
  type ScriptConfig,
} from "../utils/kindle";
import { readScriptKey, removeScriptKey, saveScriptKey } from "./kindle-key";
import { importScriptKey, newPairingId, prepareScriptRequest } from "./kindle-script";
import type { parseRuntimeMessage } from "./runtime-message";

const HOST = "com.mbiniek.pouch.kindle";
const CHANGED = "Account or Kindle connection changed. Reopen Pouch and check Settings.";
const UNAVAILABLE =
  "Cannot reach Pouch Kindle. Check the Windows helper installation and permissions in Settings.";
const SCRIPT_UNAVAILABLE =
  "Cannot verify Apps Script. Check the deployment URL, manifest, script properties, access and system clock.";
const SCRIPT_STORAGE =
  "Cannot access the local Apps Script key. Check browser storage and reconnect.";
const problems = new Map([
  ["invalid", "Invalid Kindle address or EPUB. Check Settings or try downloading the EPUB."],
  ["unpaired", "Kindle connection lost. Disconnect and reconnect Gmail in Settings."],
  [
    "paired",
    "Pouch Kindle is already connected. Disconnect in the original browser profile first.",
  ],
  ["cancelled", "Google sign-in cancelled or timed out."],
  ["auth", "Gmail access was denied or expired. Check the OAuth client and reconnect in Settings."],
  ["network", "Could not reach Google. Check your connection."],
  ["storage", "Cannot read or save Windows credentials. Check the Pouch Kindle installation."],
  ["quota", "Gmail rate limit reached. Try again later."],
  ["rejected", "Gmail rejected the message. Check the Gmail API and account restrictions."],
  ["size", KINDLE_SIZE_ERROR],
  ["unknown", KINDLE_UNKNOWN],
  ["busy", "Another Kindle operation is in progress."],
]);
const connectionSchema = v.object({
  id: kindleId,
  owner: v.string(),
  sender: v.pipe(v.string(), v.email()),
  recipient: kindleAddress,
  // An existing Windows installation has no script field.
  script: v.optional(scriptConfig),
});
const replySchema = v.object({
  status: v.string(),
  id: v.optional(kindleId),
  sender: v.optional(v.pipe(v.string(), v.email())),
});

type KindleMessage = Extract<
  ReturnType<typeof parseRuntimeMessage>,
  {
    type:
      | "getKindleStatus"
      | "connectKindle"
      | "connectKindleScript"
      | "disconnectKindle"
      | "sendToKindle";
  }
>;
type Connection = v.InferOutput<typeof connectionSchema>;

export function isKindlePage(sender: browser.runtime.MessageSender, page: "popup" | "options") {
  return (
    sender.id === browser.runtime.id &&
    sender.url === browser.runtime.getURL(`${page}/${page}.html`)
  );
}

async function readConnection() {
  const data = await browser.storage.local.get(KINDLE_KEY);
  const parsed = v.safeParse(connectionSchema, data[KINDLE_KEY]);
  return parsed.success ? parsed.output : undefined;
}

export async function popupKindleId(owner: string): Promise<string | undefined> {
  try {
    const connection = await readConnection();
    if (connection?.owner !== owner) return;
    if (!connection.script && typeof browser.runtime.connectNative !== "function") return;
    const permission = connection.script ? SCRIPT_PERMISSION : KINDLE_PERMISSION;
    if (!(await browser.permissions.contains(permission))) return;
    // The connection record can outlive its separately stored profile key.
    if (connection.script && !(await readScriptKey(connection.id, connection.script))) return;
    return connection.id;
  } catch {
    // Missing access must not prevent the popup from displaying saved articles.
  }
  return undefined;
}

async function stillConnected(connection: Connection, currentOwner: () => string | undefined) {
  const active = await readConnection();
  const owned = await checkContentOwner(connection.owner).then(
    () => true,
    () => false,
  );
  return (
    active?.id === connection.id &&
    active.owner === connection.owner &&
    active.recipient === connection.recipient &&
    active.sender === connection.sender &&
    active.script?.url === connection.script?.url &&
    active.script?.property === connection.script?.property &&
    owned &&
    (await browser.permissions.contains(
      connection.script ? SCRIPT_PERMISSION : KINDLE_PERMISSION,
    )) &&
    connection.owner === currentOwner() &&
    !getStorageDiagnostic()
  );
}

async function connectScript(
  { owner, config, secret }: Extract<KindleMessage, { type: "connectKindleScript" }>["payload"],
  currentOwner: () => string | undefined,
): Promise<KindleReply> {
  const key = await importScriptKey(secret);
  const check = await prepareScriptRequest(config, key, { type: "check" });
  const { status, sender, recipient } = await check();
  if (status !== "ready") return { error: SCRIPT_UNAVAILABLE };
  const id = newPairingId();
  try {
    await saveScriptKey({ ...config, id, key });
  } catch {
    return { error: SCRIPT_STORAGE };
  }
  let saved = false;
  try {
    if (
      !(await browser.permissions.contains(SCRIPT_PERMISSION)) ||
      owner !== currentOwner() ||
      getStorageDiagnostic()
    )
      return { error: CHANGED };
    await setLocal("save Kindle connection", {
      [KINDLE_KEY]: { id, owner, sender, recipient, script: config },
    });
    saved = true;
    return { success: true };
  } finally {
    if (!saved) await removeScriptKey(id).catch(() => {});
  }
}

async function disconnectScript(id: string, config: ScriptConfig): Promise<KindleReply> {
  let revoked = false;
  try {
    const key = await readScriptKey(id, config);
    if (key && (await browser.permissions.contains(SCRIPT_PERMISSION))) {
      const revoke = await prepareScriptRequest(config, key, { type: "disconnect" });
      revoked = (await revoke()).status === "disconnected";
    }
  } catch {
    // Local removal must also work offline, after revocation or after deleting a deployment.
  }
  try {
    await removeScriptKey(id);
  } catch {
    return { error: SCRIPT_STORAGE };
  }
  await removeLocal("remove Kindle connection", KINDLE_KEY);
  return {
    success: true,
    warning: revoked
      ? undefined
      : `Disconnected locally. Delete ${config.property} from Apps Script properties to revoke this key.`,
  };
}

function exchange(port: browser.runtime.Port, message: object) {
  return new Promise<v.InferOutput<typeof replySchema>>((resolve, reject) => {
    const timer = setTimeout(failed, 250_000);
    function cleanup() {
      clearTimeout(timer);
      port.onMessage.removeListener(receive);
      port.onDisconnect.removeListener(failed);
    }
    function failed() {
      void browser.runtime.lastError;
      cleanup();
      reject(new Error("Native host unavailable"));
    }
    function receive(raw: unknown) {
      const parsed = v.safeParse(replySchema, raw);
      if (!parsed.success) return failed();
      cleanup();
      resolve(parsed.output);
    }
    port.onMessage.addListener(receive);
    port.onDisconnect.addListener(failed);
    try {
      port.postMessage(message);
    } catch {
      failed();
    }
  });
}

let busy = false;

/** Both delivery methods share the same profile, owner checks and send lock. */
export async function handleKindle(
  message: KindleMessage,
  currentOwner: () => string | undefined,
): Promise<KindleReply> {
  const changing = message.type !== "getKindleStatus";
  if (changing && busy) return { error: problems.get("busy") };
  if (changing) busy = true;
  let port: browser.runtime.Port | undefined;
  let submitted = false;
  let script = message.type === "connectKindleScript";
  try {
    const connection = await readConnection();
    script ||= !!connection?.script;
    if (message.type === "getKindleStatus") {
      const owner = currentOwner();
      return {
        success: true,
        owner,
        connected: !!connection,
        script: !!connection?.script,
        helperReady: typeof browser.runtime.connectNative === "function",
        id: connection?.id,
        ...(connection?.owner === owner && connection
          ? {
              sender: connection.sender,
              recipient: connection.recipient,
              property: connection.script?.property,
            }
          : {}),
      };
    }
    if (getStorageDiagnostic()) return { error: CHANGED };
    if (message.type === "disconnectKindle" && connection?.script) {
      if (message.payload.id !== connection.id) return { error: CHANGED };
      return await disconnectScript(connection.id, connection.script);
    }
    if (!(await browser.permissions.contains(script ? SCRIPT_PERMISSION : KINDLE_PERMISSION)))
      return { error: script ? "Allow Apps Script access in Pouch Settings." : UNAVAILABLE };
    if (message.type === "disconnectKindle") {
      if (!connection || message.payload.id !== connection.id) return { error: CHANGED };
      port = browser.runtime.connectNative(HOST);
      const { status } = await exchange(port, { type: "disconnect", id: connection.id });
      if (!["disconnected", "localOnly", "unpaired"].includes(status))
        return { error: problems.get(status) ?? UNAVAILABLE };
      await removeLocal("remove Kindle connection", KINDLE_KEY);
      return {
        success: true,
        warning:
          status === "disconnected"
            ? undefined
            : "Disconnected locally. Check Pouch access in your Google Account and revoke it if needed.",
      };
    }
    const owner = currentOwner();
    if (!owner || owner !== message.payload.owner) return { error: CHANGED };
    if (message.type === "connectKindleScript") {
      if (connection) return { error: CHANGED };
      return await connectScript(message.payload, currentOwner);
    }
    if (message.type === "connectKindle") {
      if (connection) return { error: CHANGED };
      const { recipient } = message.payload;
      port = browser.runtime.connectNative(HOST);
      const { status, id, sender } = await exchange(port, { type: "connect", recipient });
      if (status !== "connected" || !id || !sender)
        return { error: problems.get(status) ?? UNAVAILABLE };
      // Discard the new grant if the user switched accounts during sign-in or
      // we cannot persist its identifier. Only that exact grant can be revoked.
      let saved = false;
      try {
        if (owner !== currentOwner() || getStorageDiagnostic()) return { error: CHANGED };
        await setLocal("save Kindle connection", {
          [KINDLE_KEY]: { id, owner, recipient, sender },
        });
        saved = true;
        return { success: true };
      } finally {
        if (!saved) {
          await browser.runtime.sendNativeMessage(HOST, { type: "disconnect", id }).catch(() => {});
        }
      }
    }
    const { id, fileName, epub } = message.payload;
    if (!connection || connection.owner !== owner || connection.id !== id)
      return { error: CHANGED };
    let deliver: () => Promise<{ status: string }>;
    if (connection.script) {
      const key = await readScriptKey(id, connection.script);
      if (!key) return { error: SCRIPT_STORAGE };
      const check = await prepareScriptRequest(connection.script, key, { type: "check" });
      const { status, sender, recipient } = await check();
      if (status !== "ready") return { error: SCRIPT_UNAVAILABLE };
      if (sender !== connection.sender || recipient !== connection.recipient)
        return { error: "Apps Script sender or recipient changed. Check Settings and reconnect." };
      deliver = await prepareScriptRequest(connection.script, key, {
        type: "send",
        sender,
        recipient,
        fileName,
        epub,
      });
    } else {
      const native = browser.runtime.connectNative(HOST);
      port = native;
      const ready = await exchange(native, {
        type: "prepare",
        id,
        recipient: connection.recipient,
      });
      if (ready.status !== "ready") return { error: problems.get(ready.status) ?? UNAVAILABLE };
      deliver = () => exchange(native, { type: "send", fileName, epub });
    }
    if (!(await stillConnected(connection, currentOwner))) return { error: CHANGED };
    submitted = true;
    const { status } = await deliver();
    if (status === "changed") return { error: CHANGED };
    if (status !== "sent") return { error: problems.get(status) ?? KINDLE_UNKNOWN };
    reportRemoteOutcome("Gmail send", "succeeded");
    return { success: true };
  } catch (error) {
    if (error instanceof FatalStorageError) throw error;
    return { error: submitted ? KINDLE_UNKNOWN : script ? SCRIPT_UNAVAILABLE : UNAVAILABLE };
  } finally {
    if (changing) busy = false;
    port?.disconnect();
  }
}
