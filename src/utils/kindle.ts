import * as v from "valibot";

export const KINDLE_KEY = "kindleConnection";
export const KINDLE_PERMISSION: browser.permissions.Permissions = {
  permissions: ["nativeMessaging"],
};
// Apps Script receives POSTs on the first host and serves receipts on the second.
export const SCRIPT_ORIGINS = [
  "https://script.google.com/*",
  "https://script.googleusercontent.com/*",
];
export const SCRIPT_PERMISSION: browser.permissions.Permissions = { origins: SCRIPT_ORIGINS };
export const scriptUrl = v.pipe(
  v.string(),
  v.regex(/^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]{20,200}\/exec$/),
);
export const scriptProperty = v.pipe(v.string(), v.regex(/^POUCH_[A-Za-z0-9_-]{1,32}$/));
export const scriptSecret = v.pipe(v.string(), v.regex(/^[0-9a-f]{64}$/));
export const scriptConfig = v.object({ url: scriptUrl, property: scriptProperty });
export type ScriptConfig = v.InferOutput<typeof scriptConfig>;
export const KINDLE_LIMIT = 25_000_000;
export const KINDLE_SIZE_ERROR =
  "EPUB exceeds 25 MB. Select fewer articles or download it instead.";
export const KINDLE_UNKNOWN = "Delivery status unknown. Check Gmail Sent before sending again.";
export function kindleSentMessage(omittedImages = false) {
  const status = "Gmail accepted the EPUB. Kindle delivery may take a few minutes.";
  return omittedImages ? `${status} Some images were omitted.` : status;
}

export const kindleAddress = v.pipe(
  v.string(),
  v.maxLength(75),
  v.regex(/^[a-zA-Z0-9_+-]+(\.[a-zA-Z0-9_+-]+)*@kindle\.com$/),
);
export const kindleId = v.pipe(v.string(), v.regex(/^[A-Z2-7]{26,64}$/));

export interface KindleReply {
  success?: boolean;
  error?: string;
  warning?: string;
  owner?: string;
  id?: string;
  connected?: boolean;
  helperReady?: boolean;
  script?: boolean;
  property?: string;
  sender?: string;
  recipient?: string;
}
