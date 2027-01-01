import * as v from "valibot";
import { kindleAddress, type ScriptConfig } from "../utils/kindle";

const utf8 = new TextEncoder();
const receipt = v.tuple([
  v.literal("pouch-reply-1"),
  v.string(),
  v.string(),
  v.pipe(v.string(), v.email()),
  kindleAddress,
  v.string(),
]);

export function newPairingId(): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) => alphabet[n & 31]).join("");
}

export function importScriptKey(secret: string) {
  return crypto.subtle.importKey(
    "raw",
    utf8.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
}

type ScriptAction =
  | { type: "check" | "disconnect" }
  | { type: "send"; sender: string; recipient: string; fileName: string; epub: string };

// Sign the exact ordered fields consumed by Code.gs. A fresh nonce also binds
// the signed receipt to this request. The key itself never goes over the wire.
export async function prepareScriptRequest(
  config: ScriptConfig,
  key: CryptoKey,
  action: ScriptAction,
) {
  const nonce = crypto.randomUUID();
  const fields = ["pouch-1", action.type, config.property, nonce, Date.now()];
  if (action.type === "send")
    fields.push(action.sender, action.recipient, action.fileName, action.epub);
  const tag = await crypto.subtle.sign("HMAC", key, utf8.encode(JSON.stringify(fields)));
  const body = JSON.stringify([...fields, new Uint8Array(tag).toBase64()]);

  // The caller must recheck the account after signing, before disclosing the book.
  return async () => {
    const response = await fetch(config.url, {
      method: "POST",
      body,
      headers: { "Content-Type": "text/plain;charset=UTF-8" },
      credentials: "omit",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
    });
    if (!response.ok || new URL(response.url).origin !== "https://script.googleusercontent.com")
      throw new Error("Missing Apps Script receipt");
    const parsed = v.safeParse(receipt, await response.json());
    if (!parsed.success) throw new Error("Invalid Apps Script receipt");
    const [protocol, requestId, status, sender, recipient, signature] = parsed.output;
    if (
      requestId !== nonce ||
      !(await crypto.subtle.verify(
        "HMAC",
        key,
        Uint8Array.fromBase64(signature),
        utf8.encode(JSON.stringify([protocol, requestId, status, sender, recipient])),
      ))
    )
      throw new Error("Unverified Apps Script receipt");
    return { status, sender, recipient };
  };
}
