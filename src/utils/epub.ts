import type { StoredArticleContent } from "./content-store";
import { createZipStore } from "./zip";

/**
 * Builds an EPUB 3 from stored Readability captures. Entries
 * are stored uncompressed. The popup uses DOM parsing and XML serialization.
 */

const DROP_TAGS =
  "script|style|iframe|object|embed|form|input|button|select|textarea|noscript|svg|video|audio|source|canvas|template|base|link|meta";
const BLOCK_TAGS = new RegExp(`<(${DROP_TAGS})\\b[^>]*>[\\s\\S]*?<\\/\\1\\s*>`, "gi");
const VOID_BLOCK_TAGS = new RegExp(`<(${DROP_TAGS})\\b[^>]*\\/?>`, "gi");
const COMMENT_TAG = /<!--[\s\S]*?-->/g;
// XML 1.0 legal chars only: tab, LF, CR and #x20-#xD7FF etc. Everything below
// #x20 except tab/LF/CR is illegal and must go before serialization.
// eslint-disable-next-line no-control-regex -- stripping control chars is the point
const XML_ILLEGAL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\uD800-\uDFFF\uFFFE\uFFFF]/gu;
const ON_ATTR = /\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;
const JS_URL =
  /(href|src)\s*=\s*(["']?)\s*j[\t\n\r]*a[\t\n\r]*v[\t\n\r]*a[\t\n\r]*s[\t\n\r]*c[\t\n\r]*r[\t\n\r]*i[\t\n\r]*p[\t\n\r]*t[\t\n\r]*:[^"'>\s]*\2/gi;
const DISALLOWED_ATTR =
  /\s(class|id|style|srcset|sizes|loading|width|height|align|bgcolor|face|data-[\w-]*)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi;

// Readability output is article HTML, but EPUB chapters are XHTML parsed by
// strict readers: unknown elements are unwrapped (text is kept), only
// allowlisted attributes survive, comments and XML-illegal characters are
// dropped, and the result is re-validated as XHTML before use.
const ALLOWED_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "blockquote",
  "br",
  "caption",
  "cite",
  "code",
  "col",
  "colgroup",
  "data",
  "dd",
  "del",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "rp",
  "rt",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strike",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "time",
  "tr",
  "u",
  "ul",
  "var",
  "wbr",
]);
const ALLOWED_ATTRS = new Set([
  "alt",
  "cite",
  "colspan",
  "datetime",
  "href",
  "rowspan",
  "src",
  "start",
  "title",
]);

const DROP_SELECTOR = `${DROP_TAGS.split("|").join(",")}`;

/** Browsers strip tab/LF/CR anywhere in a URL before scheme checks. */
const isJavaScriptUrl = (value: string): boolean =>
  /^\s*javascript:/i.test(value.replace(/[\t\n\r]/g, ""));

function cleanAttributes(element: Element): void {
  for (const attr of Array.from(element.attributes)) {
    const name = attr.name.toLowerCase();
    if (!ALLOWED_ATTRS.has(name)) {
      element.removeAttribute(attr.name);
      continue;
    }
    const value = attr.value.replace(XML_ILLEGAL_CHARS, "");
    if (value !== attr.value) element.setAttribute(attr.name, value);
    if ((name === "href" || name === "src") && isJavaScriptUrl(value)) {
      element.setAttribute(attr.name, "#");
    }
  }
}

function isXhtmlWellFormed(fragment: string): boolean {
  if (typeof DOMParser === "undefined") return true;
  const doc = new DOMParser().parseFromString(
    `<div xmlns="http://www.w3.org/1999/xhtml">${fragment}</div>`,
    "application/xhtml+xml",
  );
  return doc.querySelector("parsererror") === null;
}

function httpUrl(value: string, base?: string): string | undefined {
  const url = URL.parse(value, base);
  return url?.protocol === "https:" || url?.protocol === "http:" ? url.href : undefined;
}

// A book owns its images. Never use a site's path or file name as a ZIP entry.
export type EpubImages = ReadonlyMap<string, { index: number; jpeg: Uint8Array }>;
const imagePath = (index: number) => `images/image-${index}.jpg`;

function imageSource(image: HTMLImageElement, articleUrl: string): string | undefined {
  const src = image.getAttribute("src")?.trim();
  if (!src || src.startsWith("#")) return;
  const url = URL.parse(src, articleUrl);
  if (!url || url.username || url.password) return;
  url.hash = "";
  return url.href;
}

function articleBody(html: string, resolveImages: boolean): HTMLElement {
  const root = new DOMParser().parseFromString(html, "text/html").body;
  for (const el of root.querySelectorAll(DROP_SELECTOR)) el.remove();
  if (resolveImages) {
    // Readability can leave lazy-loaded images with just a placeholder or srcset.
    // Pick a source before the XHTML sanitizer removes the auxiliary attributes.
    for (const image of root.querySelectorAll("img")) {
      const lazy =
        image.getAttribute("data-src") ||
        image.getAttribute("data-lazy-src") ||
        image.getAttribute("data-original");
      const srcset = image.getAttribute("srcset") || image.getAttribute("data-srcset");
      // Commas inside a URL (e.g. a CDN transformation) are part of the URL.
      const candidate = srcset?.trim().split(/\s+/, 1)[0].replace(/,$/, "");
      const src = image.getAttribute("src")?.trim();
      const replacement = lazy || candidate;
      if (replacement && (!src || /^(?:data:|blob:)/i.test(src) || src === "#"))
        image.setAttribute("src", replacement);
    }
  }
  return root;
}

/** Discover only images that survive the same filtering as the final chapter. */
export function* epubImageSources(records: readonly StoredArticleContent[]) {
  if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") return;
  for (const record of records) {
    if (!/<img\b/i.test(record.html)) continue;
    const root = articleBody(record.html, true);
    for (const image of root.querySelectorAll("img")) {
      const src = imageSource(image, record.url);
      if (src) yield src;
    }
  }
}

// Relative links belong to the site. An image must be in the EPUB or become a link.
function resolveResources(root: HTMLElement, articleUrl: string, images?: EpubImages): void {
  for (const link of root.querySelectorAll("a[href]")) {
    const href = httpUrl(link.getAttribute("href") ?? "", articleUrl);
    if (href) link.setAttribute("href", href);
    else link.removeAttribute("href");
  }
  for (const image of root.querySelectorAll("img")) {
    const alt = image.alt.trim();
    const src = imageSource(image, articleUrl);
    const file = src && images?.get(src);
    if (file) {
      image.setAttribute("src", imagePath(file.index));
      image.setAttribute("alt", alt);
      continue;
    }
    const href = src && httpUrl(src, articleUrl);
    if (!href || image.closest("a")) {
      image.replaceWith(alt || (href ? "Image" : ""));
      continue;
    }
    const link = root.ownerDocument.createElement("a");
    link.href = href;
    link.textContent = alt || "Image";
    image.replaceWith(link);
  }
  // Galleries can put captions between images. XHTML allows only one
  // figcaption, first or last in its figure. Keep other captions in place.
  for (const caption of root.querySelectorAll("figcaption")) {
    const figure = caption.parentElement;
    if (
      figure?.localName === "figure" &&
      (figure.firstElementChild === caption ||
        (figure.lastElementChild === caption &&
          figure.firstElementChild?.localName !== "figcaption"))
    )
      continue;
    const block = root.ownerDocument.createElement("div");
    while (caption.firstChild) block.append(caption.firstChild);
    caption.replaceWith(block);
  }
}

/** DOM-based sanitize + XML serialization; produces a well-formed XHTML fragment. */
function toXhtmlFragmentDom(
  html: string,
  articleUrl?: string,
  images?: EpubImages,
): string | undefined {
  if (typeof DOMParser === "undefined" || typeof XMLSerializer === "undefined") {
    return undefined;
  }
  const root = articleBody(html, !!images);
  const doc = root.ownerDocument;
  // Comments can contain "--" which is illegal in XML, and conditional
  // comments carry nothing a reader needs.
  const comments: Comment[] = [];
  const commentWalker = doc.createTreeWalker(root, NodeFilter.SHOW_COMMENT);
  while (commentWalker.nextNode()) comments.push(commentWalker.currentNode as Comment);
  for (const comment of comments) comment.remove();
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (!ALLOWED_TAGS.has(el.tagName.toLowerCase())) {
      // Unknown elements (o:p, Vue/Angular artifacts, custom elements) are
      // unwrapped so their text survives without their markup or attributes.
      el.replaceWith(...Array.from(el.childNodes));
      continue;
    }
    cleanAttributes(el);
  }
  if (articleUrl !== undefined) resolveResources(root, articleUrl, images);
  const textWalker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (textWalker.nextNode()) texts.push(textWalker.currentNode as Text);
  for (const text of texts) {
    text.data = text.data.replace(XML_ILLEGAL_CHARS, "");
  }
  const xml = new XMLSerializer();
  let out = "";
  for (const node of Array.from(root.childNodes)) out += xml.serializeToString(node);
  // XMLSerializer on an HTML tree does not guarantee well-formedness; if the
  // fragment does not re-parse as XHTML, let the caller fall back.
  return isXhtmlWellFormed(out) ? out : undefined;
}

/** Fallback for non-DOM environments: strips what a reader must never see. */
function sanitizeArticleHtml(html: string): string {
  return html
    .replace(COMMENT_TAG, "")
    .replace(XML_ILLEGAL_CHARS, "")
    .replace(BLOCK_TAGS, "")
    .replace(VOID_BLOCK_TAGS, "")
    .replace(ON_ATTR, "")
    .replace(JS_URL, '$1="#"')
    .replace(DISALLOWED_ATTR, "");
}

// EPUB content documents are XHTML: void elements must self-close and
// &nbsp; is not a defined XML entity. This path covers environments without
// DOMParser; it cannot fix entities or markup the regexes cannot see.
const VOID_TAGS = "area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr";
const VOID_OPEN = new RegExp(`<(${VOID_TAGS})((?:"[^"]*"|'[^']*'|[^'">])*)>`, "gi");
const VOID_CLOSE = new RegExp(`</(?:${VOID_TAGS})\\s*>`, "gi");

/** Converts sanitized article HTML into an XHTML fragment. */
function toXhtmlFragment(
  html: string,
  text: string,
  articleUrl?: string,
  images?: EpubImages,
): string {
  // Collections and Kindle attachments need a DOM to resolve links and validate
  // every chapter. Fall back to plain text if either step is unavailable.
  if (typeof DOMParser !== "undefined" || articleUrl !== undefined) {
    return toXhtmlFragmentDom(html, articleUrl, images)?.trim() || `<p>${escapeXml(text)}</p>`;
  }
  return sanitizeArticleHtml(html)
    .replace(VOID_CLOSE, "")
    .replace(VOID_OPEN, (_match, tag: string, attrs: string) => {
      const cleaned = attrs.replace(/\/?\s*$/, "");
      return `<${tag}${cleaned}/>`;
    })
    .replace(/&nbsp;/g, "&#160;");
}

const escapeXml = (text: string): string =>
  text
    .replace(XML_ILLEGAL_CHARS, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

const escapeAttr = escapeXml;

const XHTML_TEMPLATE = (
  lang: string,
  title: string,
  body: string,
) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeAttr(lang)}" lang="${escapeAttr(lang)}">
<head>
<meta charset="utf-8"/>
<title>${escapeXml(title)}</title>
<style>
body { font-family: serif; line-height: 1.6; margin: 0 auto; max-width: 40em; padding: 1em; }
h1 { font-size: 1.5em; } h2 { font-size: 1.2em; } h3 { font-size: 1.1em; }
img { max-width: 100%; height: auto; }
</style>
</head>
<body>
${body}
</body>
</html>
`;

interface Chapter {
  id: string;
  href: string;
  title: string;
  lang: string;
  xhtml: string;
}

interface Publication {
  uid: string;
  title: string;
  creator?: string;
  description?: string;
  language: string;
  modified: string;
  chapters: readonly Chapter[];
  images?: EpubImages;
}

const NAV_TEMPLATE = ({
  language: lang,
  title,
  chapters,
}: Publication) => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${escapeAttr(lang)}" lang="${escapeAttr(lang)}">
<head><meta charset="utf-8"/><title>${escapeXml(title)}</title></head>
<body>
<nav epub:type="toc" id="toc"><h1>${escapeXml(title)}</h1>
<ol>${chapters.map((chapter) => `<li><a href="${chapter.href}">${escapeXml(chapter.title)}</a></li>`).join("\n")}</ol>
</nav>
</body>
</html>
`;

const OPF_TEMPLATE = (options: Publication) => `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id" xml:lang="${escapeAttr(options.language)}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/">
<dc:identifier id="pub-id">${escapeXml(options.uid)}</dc:identifier>
<dc:title>${escapeXml(options.title)}</dc:title>
${options.creator ? `<dc:creator>${escapeXml(options.creator)}</dc:creator>` : ""}
<dc:language>${escapeXml(options.language)}</dc:language>
${options.description ? `<dc:description>${escapeXml(options.description)}</dc:description>` : ""}
<meta property="dcterms:modified">${escapeXml(options.modified)}</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${options.chapters.map(({ id, href }) => `<item id="${id}" href="${href}" media-type="application/xhtml+xml"/>`).join("\n")}
${Array.from(options.images?.values() ?? [], ({ index }) => `<item id="image-${index}" href="${imagePath(index)}" media-type="image/jpeg"/>`).join("\n")}
</manifest>
<spine>${options.chapters.map(({ id }) => `<itemref idref="${id}"/>`).join("\n")}</spine>
</package>
`;

const CONTAINER_XML = `<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`;

// Sites sometimes supply a human-readable date. Preserve it in full as text;
// only machine-readable dates belong in an XHTML datetime attribute.
const PUBLICATION_DATE =
  /^\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?(?:Z|[+-]\d\d:?\d\d)?)?$/;

function publicationDate(value?: string): string {
  const date = value?.trim();
  if (!date) return "";
  const label = PUBLICATION_DATE.test(date)
    ? `<time datetime="${escapeAttr(date)}">${escapeXml(date.slice(0, 10))}</time>`
    : escapeXml(date);
  return `<p class="date">${label}</p>`;
}

function buildChapter(
  record: StoredArticleContent,
  linkResources: boolean,
  images?: EpubImages,
  number?: number,
): Chapter {
  const id = number === undefined ? "chapter" : `chapter-${String(number).padStart(3, "0")}`;
  const title = record.title?.replace(XML_ILLEGAL_CHARS, "").trim() || record.url;
  const lang =
    record.lang && /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{1,8})*$/.test(record.lang) ? record.lang : "en";
  const source = number === undefined ? undefined : httpUrl(record.url);

  const meta = [
    record.byline ? `<p class="author"><strong>${escapeXml(record.byline)}</strong></p>` : "",
    publicationDate(record.publishedTime),
    record.siteName ? `<p class="site">${escapeXml(record.siteName)}</p>` : "",
    source ? `<p class="source"><a href="${escapeAttr(source)}">Source</a></p>` : "",
  ].join("");
  const body = toXhtmlFragment(
    record.html,
    record.text,
    linkResources ? record.url : undefined,
    images,
  );
  const chapterBody = `<h1>${escapeXml(title)}</h1>${meta}<div class="article">${body}</div>`;
  return { id, href: `${id}.xhtml`, title, lang, xhtml: XHTML_TEMPLATE(lang, title, chapterBody) };
}

function packageEpub(publication: Publication): Uint8Array<ArrayBuffer> {
  return createZipStore([
    { name: "mimetype", data: "application/epub+zip" },
    { name: "META-INF/container.xml", data: CONTAINER_XML },
    { name: "OEBPS/content.opf", data: OPF_TEMPLATE(publication) },
    { name: "OEBPS/nav.xhtml", data: NAV_TEMPLATE(publication) },
    ...publication.chapters.map(({ href, xhtml }) => ({ name: `OEBPS/${href}`, data: xhtml })),
    ...Array.from(publication.images?.values() ?? [], ({ index, jpeg }) => ({
      name: `OEBPS/${imagePath(index)}`,
      data: jpeg,
    })),
  ]);
}

export function buildEpub(
  record: StoredArticleContent,
  { linkResources = false, images }: { linkResources?: boolean; images?: EpubImages } = {},
): Uint8Array<ArrayBuffer> {
  const chapter = buildChapter(record, linkResources || !!images, images);
  return packageEpub({
    uid: `urn:pouch:article:${encodeURIComponent(record.url).slice(0, 200)}`,
    title: chapter.title,
    creator: record.byline,
    description: record.excerpt,
    language: chapter.lang,
    modified: (record.capturedAt || new Date().toISOString()).replace(/\.\d+Z$/, "Z"),
    chapters: [chapter],
    images,
  });
}

/** Use the reader's calendar day even when UTC is already on another day. */
export function epubCollectionNames(createdAt: Date) {
  const month = String(createdAt.getMonth() + 1).padStart(2, "0");
  const day = String(createdAt.getDate()).padStart(2, "0");
  const date = `${createdAt.getFullYear()}-${month}-${day}`;
  return { title: `Pouch ${date}`, fileName: `Pouch-${date}.epub` };
}

export function buildEpubCollection(
  records: readonly StoredArticleContent[],
  options: { title: string; createdAt: Date; images?: EpubImages },
): Uint8Array<ArrayBuffer> {
  if (!records.length) throw new Error("Select at least one article to export.");
  const chapters = records.map((record, index) =>
    buildChapter(record, true, options.images, index + 1),
  );
  return packageEpub({
    uid: `urn:uuid:${crypto.randomUUID()}`,
    title: options.title,
    language: chapters[0].lang,
    modified: options.createdAt.toISOString().replace(/\.\d+Z$/, "Z"),
    chapters,
    images: options.images,
  });
}

export function epubFileName(record: StoredArticleContent): string {
  const base = (record.title?.trim() || "article")
    // eslint-disable-next-line no-control-regex -- stripping control chars from a filename is the point
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  return `${base || "article"}.epub`;
}
