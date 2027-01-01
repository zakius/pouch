import { beforeEach, expect, mock, test } from "bun:test";
import {
  buildKindleBook,
  ImageAccessCancelled,
  imageOrigin,
  ImageTabRequired,
} from "../src/popup/epub-images";
import { buildEpub, buildEpubCollection } from "../src/utils/epub";
import { KINDLE_LIMIT } from "../src/utils/kindle";
import { unzipEntries } from "./helpers/zip";

const text = new TextDecoder();
const jpeg = new Uint8Array([0xff, 0xd8, 0, 0xff, 0xd9]);
const png = `data:image/png;base64,${(await Bun.file("src/chromium/icons/icon-48.png").bytes()).toBase64()}`;
const record = (html: string) => ({
  html,
  text: "Article",
  url: "https://example.org/article",
  capturedAt: "2026-03-01T22:30:45Z",
});

// Bun has no DOM or canvas. These fixtures contain only top-level images;
// expose the operations used by the real discovery and XHTML rewrite passes.
class Parser {
  parseFromString(html: string, type: string) {
    if (type !== "text/html") return { querySelector: () => null };
    const nodes: unknown[] = [];
    new HTMLRewriter()
      .on("img", {
        element(el) {
          const attrs = new Map(el.attributes);
          const index = nodes.length;
          nodes.push({
            tagName: "IMG",
            alt: attrs.get("alt") ?? "",
            get attributes() {
              return Array.from(attrs, ([name, value]) => ({ name, value }));
            },
            getAttribute: (name: string) => attrs.get(name) ?? null,
            setAttribute: (name: string, value: string) => attrs.set(name, value),
            removeAttribute: (name: string) => attrs.delete(name),
            closest: () => null,
            replaceWith: (node: unknown) => (nodes[index] = node),
          });
        },
      })
      .transform(html);
    return {
      body: {
        childNodes: nodes,
        querySelectorAll: (selector: string) =>
          selector === "img" || selector === "*" ? [...nodes] : [],
        ownerDocument: {
          createTreeWalker: () => ({ nextNode: () => null }),
          createElement: () => ({}),
        },
      },
    };
  }
}

class Serializer {
  serializeToString(node: Element | string) {
    if (typeof node === "string") return node;
    if (node.tagName !== "IMG")
      return `<a href="${(node as HTMLAnchorElement).href}">${node.textContent}</a>`;
    return `<img ${Array.from(node.attributes, ({ name, value }) => `${name}="${value}"`).join(" ")} />`;
  }
}

const requested = mock(
  async (_src: string, _init: RequestInit) =>
    new Response("contents", { headers: { "content-type": "image/webp" } }),
);
const contains = mock(async () => true);
const decode = mock(async (_blob: Blob) => ({ width: 2400, height: 900, close() {} }));
const sizes: number[][] = [];
let control: AbortController;

beforeEach(() => {
  control = new AbortController();
  requested.mockClear();
  contains.mockClear();
  decode.mockClear();
  sizes.length = 0;
  Object.assign(globalThis, {
    DOMParser: Parser,
    XMLSerializer: Serializer,
    NodeFilter: { SHOW_COMMENT: 128, SHOW_TEXT: 4 },
    window: globalThis,
    browser: { permissions: { contains }, extension: { getViews: () => [globalThis] } },
    fetch: requested,
    createImageBitmap: decode,
    OffscreenCanvas: class {
      constructor(width: number, height: number) {
        sizes.push([width, height]);
      }
      getContext() {
        return { fillRect() {}, drawImage() {} };
      }
      async convertToBlob({ type }: { type: string }) {
        return new Blob([jpeg], { type });
      }
    },
  });
});

function single(html: string, confirm = false) {
  const article = record(html);
  return buildKindleBook([article], (images) => buildEpub(article, { images }), {
    signal: control.signal,
    confirm,
  });
}

test("a local download links to a picture without requesting access or fetching it", () => {
  const article = record('<img src="/photo.jpg" alt="View">');
  const bytes = buildEpub(article, { linkResources: true });
  const chapter = text.decode(unzipEntries(bytes).get("OEBPS/chapter.xhtml"));
  expect(chapter).toContain('<a href="https://example.org/photo.jpg">View</a>');
  expect(chapter).not.toContain("<img");
  expect(contains).not.toHaveBeenCalled();
  expect(requested).not.toHaveBeenCalled();
});

test("an inline image becomes a binary file, a manifest item and a local chapter image", async () => {
  const { bytes, omittedImages } = await single(`<img src="${png}" alt="Test" onerror="bad()">`);
  const book = unzipEntries(bytes);
  expect(book.get("OEBPS/images/image-1.jpg")).toEqual(jpeg);
  expect(text.decode(book.get("OEBPS/content.opf"))).toContain(
    'href="images/image-1.jpg" media-type="image/jpeg"',
  );
  const chapter = text.decode(book.get("OEBPS/chapter.xhtml"));
  expect(chapter).toContain('<img src="images/image-1.jpg" alt="Test"');
  expect(chapter).not.toContain("data:image");
  expect(chapter).not.toContain("onerror");
  expect(omittedImages).toBe(false);
  expect(decode.mock.calls[0][0].type).toBe("image/png");
  expect(sizes).toEqual([[1600, 600]]);
  expect(requested).not.toHaveBeenCalled();
  expect(contains).not.toHaveBeenCalled();
});

test("a collection shares one resource across relative, lazy and responsive references", async () => {
  const records = [
    record('<img src="/w_800,q_90/photo.webp">'),
    record('<img src="data:image/gif;base64,AAAA" data-src="/w_800,q_90/photo.webp#other">'),
    record('<img srcset="/w_800,q_90/photo.webp 800w, /larger.webp 2x">'),
  ];
  const { bytes, omittedImages } = await buildKindleBook(
    records,
    (images) => buildEpubCollection(records, { title: "Test", createdAt: new Date(), images }),
    { signal: control.signal },
  );
  expect(omittedImages).toBe(false);
  expect(contains).toHaveBeenCalledTimes(1);
  expect(contains).toHaveBeenCalledWith({ origins: ["https://example.org/*"] });
  expect(requested).toHaveBeenCalledTimes(1);
  const [url, options] = requested.mock.calls[0];
  expect(url).toBe("https://example.org/w_800,q_90/photo.webp");
  expect(options).toMatchObject({
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    cache: "no-store",
  });
  const book = unzipEntries(bytes);
  expect([...book.keys()].filter((name) => name.includes("images/"))).toHaveLength(1);
  for (const n of [1, 2, 3]) {
    const chapter = text.decode(book.get(`OEBPS/chapter-00${n}.xhtml`));
    expect(chapter).toContain('<img src="images/image-1.jpg" alt=""');
    expect(chapter).not.toContain("webp");
  }
});

test("untrusted URLs cannot request a host grant or trigger a fetch", async () => {
  const urls = [
    "https://*.test/i",
    "file:///image",
    "javascript:void(0)",
    "http://example.org/i",
    "https://user:pass@example.org/i",
    "https://example.org:8443/i",
    "https://localhost/i",
    "https://127.1/i",
    "https://[::1]/i",
    "https://router.local/i",
    "https://intranet/i",
    "data:image/svg+xml;base64,AAAA",
  ];
  for (const url of urls) expect(imageOrigin(url)).toBeUndefined();
  const { bytes, omittedImages } = await single(
    urls.map((url) => `<img src="${url}" alt="Alt">`).join(""),
  );
  expect(omittedImages).toBe(true);
  expect(contains).not.toHaveBeenCalled();
  expect(requested).not.toHaveBeenCalled();
  expect(decode).not.toHaveBeenCalled();
  const chapter = text.decode(unzipEntries(bytes).get("OEBPS/chapter.xhtml"));
  expect(chapter).not.toContain("<img");
  expect(chapter).not.toContain("user:pass");
  expect(chapter).not.toContain("javascript:");
});

test("a missing grant stops the toolbar send and a restored tab cannot implicitly send", async () => {
  contains.mockResolvedValueOnce(false);
  await expect(single('<img src="/photo">')).rejects.toThrow(ImageTabRequired);
  await expect(single('<img src="/photo">', true)).rejects.toThrow(ImageAccessCancelled);
  expect(requested).not.toHaveBeenCalled();
});

test("failed, oversized or non-raster responses fall back to links without decoding", async () => {
  const type = { "content-type": "image/png" };
  requested
    .mockResolvedValueOnce(new Response("missing", { status: 404, headers: type }))
    .mockResolvedValueOnce(new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } }))
    .mockResolvedValueOnce(new Response("x", { headers: { ...type, "content-length": "5000001" } }))
    .mockResolvedValueOnce(new Response(new Uint8Array(5_000_001), { headers: type }))
    .mockRejectedValueOnce(new TypeError("fetch failed"));
  const { bytes, omittedImages } = await single(
    [1, 2, 3, 4, 5].map((n) => `<img src="/p${n}" alt="Missing">`).join(""),
  );
  expect(omittedImages).toBe(true);
  expect(decode).not.toHaveBeenCalled();
  const book = unzipEntries(bytes);
  expect(text.decode(book.get("OEBPS/content.opf"))).not.toContain("image/jpeg");
  expect(text.decode(book.get("OEBPS/chapter.xhtml"))).toContain(
    '<a href="https://example.org/p4">Missing</a>',
  );
});

test("undecodable images and tracking pixels do not displace a usable picture", async () => {
  decode
    .mockRejectedValueOnce(new Error("broken"))
    .mockResolvedValueOnce({ width: 1, height: 1, close() {} });
  const { bytes, omittedImages } = await single('<img src="/a"><img src="/b"><img src="/c">');
  expect(omittedImages).toBe(true);
  expect(sizes).toHaveLength(1);
  expect(unzipEntries(bytes).get("OEBPS/images/image-1.jpg")).toEqual(jpeg);
});

test("cancelling while downloading stops the book before submission", async () => {
  requested.mockImplementationOnce(async () => {
    control.abort();
    return new Response("x", { headers: { "content-type": "image/png" } });
  });
  await expect(single('<img src="/a">')).rejects.toMatchObject({ name: "AbortError" });
  expect(decode).not.toHaveBeenCalled();
});

test("the image count is bounded and an oversized EPUB is rebuilt without images", async () => {
  const records = [record(Array.from({ length: 61 }, (_, n) => `<img src="/${n}">`).join(""))];
  const sizes: number[] = [];
  const result = await buildKindleBook(
    records,
    (images) => {
      sizes.push(images.size);
      return new Uint8Array(images.size ? KINDLE_LIMIT + 1 : 100);
    },
    { signal: control.signal },
  );
  expect(sizes).toEqual([60, 0]);
  expect(requested).toHaveBeenCalledTimes(60);
  expect(result.bytes.length).toBe(100);
  expect(result.omittedImages).toBe(true);
});
