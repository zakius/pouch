import { epubImageSources, type EpubImages } from "../utils/epub";
import type { StoredArticleContent } from "../utils/content-store";
import { KINDLE_LIMIT } from "../utils/kindle";

const MAX_IMAGES = 60;
const MAX_SOURCE_BYTES = 5_000_000;
const MAX_DOWNLOAD_BYTES = 40_000_000;
const MAX_IMAGE_BYTES = 20_000_000;
const MAX_EDGE = 1600;
const INLINE_IMAGE = /^data:image\/(?:jpeg|png|gif|webp|avif);base64,/i;
const RASTER = /^image\/(?:jpeg|png|gif|webp|avif)$/i;

/** Only request individual HTTPS host names. Exclude IP literals and local names. */
export function imageOrigin(src: string): string | undefined {
  const url = URL.parse(src);
  if (!url || url.protocol !== "https:" || url.port || url.username || url.password) return;
  const host = url.hostname;
  if (
    !/^(?:[a-z0-9-]+\.)+[a-z][-a-z0-9]*$/.test(host) ||
    /(?:^|\.)(?:local|localhost|localdomain|internal|lan|home\.arpa)$/.test(host)
  )
    return;
  return `https://${host}/*`;
}

export class ImageAccessCancelled extends Error {}
export class ImageTabRequired extends Error {}

export interface KindlePreparation {
  signal: AbortSignal;
  /** Resuming a selection in a new tab must always require a fresh click. */
  confirm?: boolean;
}

// Reading the selected articles from IndexedDB loses the original user gesture.
// Request only the missing sites, directly from a fresh click in the tab.
async function askForSites(
  origins: string[],
  records: readonly StoredArticleContent[],
  signal: AbortSignal,
): Promise<boolean> {
  if (browser.extension.getViews({ type: "popup" }).includes(window)) throw new ImageTabRequired();
  const dialog = document.querySelector<HTMLDialogElement>("#image-access");
  const book = document.getElementById("image-book");
  const sites = document.getElementById("image-sites");
  const allow = document.querySelector<HTMLButtonElement>("#allow-images");
  if (!dialog || !book || !sites || !allow) throw new ImageAccessCancelled();
  book.textContent =
    records.length === 1
      ? (records[0].title || records[0].url).slice(0, 200)
      : `${records.length} articles`;
  sites.textContent = origins.map((origin) => new URL(origin).hostname).join(", ");
  dialog.returnValue = "cancel";
  const cancel = () => dialog.close("cancel");
  const choice = new Promise<string>((resolve) => {
    dialog.onclose = () => resolve(dialog.returnValue);
    allow.onclick = async () => {
      allow.disabled = true;
      try {
        const granted = await browser.permissions.request({ origins });
        if (!signal.aborted && dialog.open) dialog.close(granted ? "allow" : "denied");
      } catch {
        if (!signal.aborted && dialog.open) dialog.close("denied");
      } finally {
        allow.disabled = false;
      }
    };
  });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    dialog.showModal();
    const result = await choice;
    if (result === "skip") return false;
    if (result !== "allow") throw new ImageAccessCancelled();
    return true;
  } finally {
    signal.removeEventListener("abort", cancel);
    allow.onclick = null;
    dialog.onclose = null;
    sites.textContent = "";
    book.textContent = "";
  }
}

async function readImage(
  src: string,
  signal: AbortSignal,
  budget: { remaining: number },
): Promise<Blob | undefined> {
  if (INLINE_IMAGE.test(src)) {
    const data = src.slice(src.indexOf(",") + 1);
    if (data.length > 4 * Math.ceil(MAX_SOURCE_BYTES / 3)) return;
    return new Blob([Uint8Array.fromBase64(data)], { type: src.slice(5, src.indexOf(";")) });
  }
  if (budget.remaining <= 0) return;
  const response = await fetch(src, {
    signal,
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    cache: "no-store",
  });
  if (!response.body) return;
  const type = response.headers.get("content-type")?.split(";")[0].trim();
  if (
    !response.ok ||
    !type ||
    !RASTER.test(type) ||
    Number(response.headers.get("content-length")) > Math.min(MAX_SOURCE_BYTES, budget.remaining)
  ) {
    await response.body.cancel();
    return;
  }
  // Content-Length may be missing or describe a compressed response.
  const reader = response.body.getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(chunks, { type });
    length += value.byteLength;
    budget.remaining -= value.byteLength;
    if (length > MAX_SOURCE_BYTES || budget.remaining < 0) {
      await reader.cancel();
      return;
    }
    chunks.push(value);
  }
}

// Decode before packaging. Re-encoding makes WebP/AVIF readable on Kindle,
// flattens transparency on white and omits the original file's metadata.
async function toJpeg(blob: Blob): Promise<Uint8Array | undefined> {
  const bitmap = await createImageBitmap(blob);
  try {
    if (bitmap.width <= 1 || bitmap.height <= 1) return;
    const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    );
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const jpeg = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
    if (jpeg.type !== "image/jpeg") return;
    return new Uint8Array(await jpeg.arrayBuffer());
  } finally {
    bitmap.close();
  }
}

/** The cache, permissions check and byte budget apply to one book, across chapters. */
export async function buildKindleBook(
  records: readonly StoredArticleContent[],
  build: (images: EpubImages) => Uint8Array<ArrayBuffer>,
  { signal, confirm }: KindlePreparation,
) {
  signal.throwIfAborted();
  const sources = new Set<string>();
  let omitted = false;
  for (const src of epubImageSources(records)) {
    if (!INLINE_IMAGE.test(src) && !imageOrigin(src)) {
      omitted = true;
      continue;
    }
    sources.add(src);
    if (sources.size > MAX_IMAGES) {
      sources.delete(src);
      omitted = true;
      break;
    }
  }
  const origins = new Set(Array.from(sources, imageOrigin));
  const missing: string[] = [];
  for (const origin of origins) {
    if (origin && !(await browser.permissions.contains({ origins: [origin] })))
      missing.push(origin);
  }
  signal.throwIfAborted();
  // Even if permissions or the saved article changed during the handoff, opening
  // or restoring a tab must never be enough to send mail.
  if (confirm && !missing.length) throw new ImageAccessCancelled();
  if (missing.length && !(await askForSites(missing, records, signal))) {
    for (const src of sources) {
      const origin = imageOrigin(src);
      if (origin && missing.includes(origin)) {
        sources.delete(src);
        omitted = true;
      }
    }
  }

  const images = new Map<string, { index: number; jpeg: Uint8Array }>();
  const queue = sources.values();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const budget = { remaining: MAX_DOWNLOAD_BYTES };
  let total = 0;
  const load = async () => {
    for (const src of queue) {
      if (deadline.aborted || total >= MAX_IMAGE_BYTES) return;
      try {
        const blob = await readImage(
          src,
          AbortSignal.any([deadline, AbortSignal.timeout(5_000)]),
          budget,
        );
        if (!blob || deadline.aborted) continue;
        const jpeg = await toJpeg(blob);
        if (!jpeg || deadline.aborted || total + jpeg.length > MAX_IMAGE_BYTES) continue;
        total += jpeg.length;
        images.set(src, { index: images.size + 1, jpeg });
      } catch {
        // A missing, slow or undecodable image keeps its link or alternative text.
      }
    }
  };
  await Promise.all([load(), load(), load()]);
  signal.throwIfAborted();
  let bytes = build(images);
  if (bytes.length > KINDLE_LIMIT && images.size) {
    images.clear();
    bytes = build(images);
  }
  return { bytes, omittedImages: omitted || images.size < sources.size };
}
