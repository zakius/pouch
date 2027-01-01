import { describe, expect, test } from "bun:test";
import {
  buildEpub,
  buildEpubCollection,
  epubCollectionNames,
  epubFileName,
} from "../src/utils/epub";
import { crc32, createZipStore } from "../src/utils/zip";
import type { StoredArticleContent } from "../src/utils/content-store";
import { unzipEntries } from "./helpers/zip";

const text = new TextDecoder();

describe("crc32", () => {
  test("matches the standard check value", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });
});

describe("createZipStore", () => {
  test("does not truncate the directory count for a collection that needs ZIP64", () => {
    const entries = Array(65536).fill({ name: "test", data: "" });
    expect(() => createZipStore(entries)).toThrow(RangeError);
  });

  test("writes readable stored entries", () => {
    const zip = createZipStore([
      { name: "a.txt", data: "hello" },
      { name: "dir/b.txt", data: new Uint8Array([1, 2, 3]) },
    ]);
    const entries = unzipEntries(zip);
    expect(text.decode(entries.get("a.txt"))).toBe("hello");
    expect([...entries.get("dir/b.txt")!]).toEqual([1, 2, 3]);
    // End of central directory signature is present.
    expect(zip.at(-22)).toBe(0x50);
    expect(zip.at(-21)).toBe(0x4b);
    expect(zip.at(-20)).toBe(0x05);
    expect(zip.at(-19)).toBe(0x06);
  });
});

const record = (overrides: Partial<StoredArticleContent> = {}): StoredArticleContent => ({
  url: "https://example.com/article",
  title: "A <b>Test</b> Article",
  byline: "Jane Doe",
  html: '<p onclick="x()">Body <script>alert(1)</script>text</p><img src="https://x.test/i.png" onerror="y()">',
  text: "Body text",
  lang: "en",
  capturedAt: "2026-01-02T03:04:05.000Z",
  ...overrides,
});

describe("buildEpub", () => {
  test("strips illegal XML characters from metadata without losing supplementary characters", () => {
    const title = "A\u0001\uFFFE\uFFFF\uD800 & \uDC00📚";
    const entries = unzipEntries(buildEpub(record({ title })));
    for (const file of ["chapter.xhtml", "nav.xhtml", "content.opf"]) {
      expect(text.decode(entries.get(`OEBPS/${file}`))).toContain("A &amp; 📚");
    }
  });

  test("produces the required EPUB 3 container files", () => {
    const entries = unzipEntries(buildEpub(record()));
    expect(text.decode(entries.get("mimetype")!)).toBe("application/epub+zip");
    expect(entries.has("META-INF/container.xml")).toBe(true);
    const opf = text.decode(entries.get("OEBPS/content.opf")!);
    expect(opf).toContain('version="3.0"');
    expect(opf).toContain("<dc:title>A &lt;b&gt;Test&lt;/b&gt; Article</dc:title>");
    expect(opf).toContain("<dc:creator>Jane Doe</dc:creator>");
    expect(opf).toContain("<dc:language>en</dc:language>");
    const chapter = text.decode(entries.get("OEBPS/chapter.xhtml")!);
    expect(chapter).toContain("<h1>A &lt;b&gt;Test&lt;/b&gt; Article</h1>");
    expect(chapter).toContain('class="author"');
    // Scripts and inline handlers are stripped; the remote image URL survives.
    expect(chapter).not.toContain("<script");
    expect(chapter).not.toContain("onclick");
    expect(chapter).not.toContain("onerror");
    expect(chapter).toContain('src="https://x.test/i.png"');
    expect(entries.has("OEBPS/nav.xhtml")).toBe(true);
  });

  test("falls back to url for title and en for language", () => {
    const entries = unzipEntries(buildEpub(record({ title: undefined, lang: "not a lang!!" })));
    const opf = text.decode(entries.get("OEBPS/content.opf")!);
    expect(opf).toContain("<dc:title>https://example.com/article</dc:title>");
    expect(opf).toContain("<dc:language>en</dc:language>");
  });

  test("a single Kindle attachment keeps its metadata and falls back to safe text without a DOM", () => {
    const entries = unzipEntries(buildEpub(record(), { linkResources: true }));
    const chapter = text.decode(entries.get("OEBPS/chapter.xhtml"));
    expect(chapter).toContain("Body text");
    expect(chapter).not.toContain("<img");
    expect(text.decode(entries.get("OEBPS/content.opf"))).toContain(
      "<dc:creator>Jane Doe</dc:creator>",
    );
  });

  test("regex fallback strips comments, control chars and unsafe URLs", () => {
    const entries = unzipEntries(
      buildEpub(
        record({
          html:
            '<p>Hi&nbsp;there<br><img src="x.png">\x0Cend</p>' +
            "<!-- a -- b -->" +
            '<a href="java\tscript:alert(1)">bad</a>' +
            '<a href="https://ok.test">good</a>',
        }),
      ),
    );
    const chapter = text.decode(entries.get("OEBPS/chapter.xhtml")!);
    expect(chapter).toContain("Hi&#160;there");
    expect(chapter).toContain("<br/>");
    expect(chapter).toContain('<img src="x.png"/>');
    expect(chapter).not.toContain("\x0C");
    expect(chapter).not.toContain("<!--");
    expect(chapter).not.toContain("javascript:");
    expect(chapter).toContain('href="#"');
    expect(chapter).toContain('href="https://ok.test"');
  });
});

describe("epubFileName", () => {
  test("sanitizes filesystem-hostile characters", () => {
    expect(epubFileName(record({ title: 'a/b\\c:d*e?f"g<h>i|j' }))).toBe(
      "a b c d e f g h i j.epub",
    );
    expect(epubFileName(record({ title: "   " }))).toBe("article.epub");
  });
});

describe("buildEpubCollection", () => {
  const createdAt = new Date("2026-03-01T22:30:45.123Z");
  const options = { title: 'Prasówka <1> & "2"', createdAt };

  test("uses the local date for both names, including just after midnight", () => {
    const before = process.env.TZ;
    try {
      process.env.TZ = "Europe/Warsaw";
      const local = new Date("2026-05-01T22:01:00Z");
      expect(epubCollectionNames(local)).toEqual({
        title: "Pouch 2026-05-02",
        fileName: "Pouch-2026-05-02.epub",
      });
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });

  test("rejects an empty selection and gives a one-article issue its own identity", () => {
    expect(() => buildEpubCollection([], options)).toThrow("at least one");
    const bytes = buildEpubCollection([record()], options);
    const entries = unzipEntries(bytes);
    expect([...entries.keys()]).toEqual([
      "mimetype",
      "META-INF/container.xml",
      "OEBPS/content.opf",
      "OEBPS/nav.xhtml",
      "OEBPS/chapter-001.xhtml",
    ]);
    expect(new DataView(bytes.buffer, bytes.byteOffset).getUint16(8, true)).toBe(0);
    expect(text.decode(entries.get("mimetype"))).toBe("application/epub+zip");
    expect(text.decode(entries.get("META-INF/container.xml"))).toContain(
      'full-path="OEBPS/content.opf"',
    );
    const opf = text.decode(entries.get("OEBPS/content.opf"));
    expect(opf).toContain('id="pub-id">urn:uuid:');
    expect(opf).toContain("Prasówka &lt;1&gt; &amp; &quot;2&quot;");
    expect(opf).toContain('property="dcterms:modified">2026-03-01T22:30:45Z');
    expect(opf).not.toContain("Jane Doe");
    expect(text.decode(entries.get("OEBPS/nav.xhtml"))).toContain('href="chapter-001.xhtml"');
  });

  test("navigation and spine point to the same three chapters in order, even with repeated titles", () => {
    const records = ["Żółć & <tekst>", "Dwa", "Żółć & <tekst>"].map((title, index) =>
      record({
        title,
        url: `https://example.com/${index}?a=1&b=2`,
        text: `Text ${index}`,
        html: `<p>Text ${index}</p>`,
        siteName: "A & B",
        publishedTime: "2025-01-03T11:30:00Z",
        lang: index === 1 ? "de" : "pl",
      }),
    );
    const entries = unzipEntries(buildEpubCollection(records, options));
    const opf = text.decode(entries.get("OEBPS/content.opf"));
    const nav = text.decode(entries.get("OEBPS/nav.xhtml"));
    const manifest = new Map(
      [...opf.matchAll(/<item id="([^"]+)" href="([^"]+)"/g)].map(([, id, href]) => [id, href]),
    );
    expect(manifest.size).toBe(4);
    expect(manifest.get("nav")).toBe("nav.xhtml");
    const spine = [...opf.matchAll(/<itemref idref="([^"]+)"/g)].map(([, id]) => manifest.get(id));
    const links = [...nav.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)];
    expect(links.map(([, href]) => href)).toEqual(spine);
    expect(new Set(spine).size).toBe(3);
    expect(links.map(([, , title]) => title)).toEqual([
      "Żółć &amp; &lt;tekst&gt;",
      "Dwa",
      "Żółć &amp; &lt;tekst&gt;",
    ]);
    for (const [index, [, href, label]] of links.entries()) {
      const chapter = text.decode(entries.get(`OEBPS/${href}`));
      expect(chapter).toContain(`<h1>${label}</h1>`);
      expect(chapter).toContain(`href="https://example.com/${index}?a=1&amp;b=2"`);
      expect(chapter).toContain(`Text ${index}`);
      expect(chapter).toContain(`xml:lang="${records[index].lang}"`);
      expect(chapter).toContain("Jane Doe");
      expect(chapter).toContain("A &amp; B");
      expect(chapter).toContain("2025-01-03");
    }
  });

  test("safe text fallback, no made-up publish time, and no active source URL", () => {
    const article = record({
      url: "javascript:alert(1)",
      title: undefined,
      byline: undefined,
      html: "<span><p>broken<foo",
      text: 'Czytać <&> "teraz"\u0001',
    });
    const entries = unzipEntries(buildEpubCollection([article], options));
    const chapter = text.decode(entries.get("OEBPS/chapter-001.xhtml"));
    expect(chapter).toContain("<h1>javascript:alert(1)</h1>");
    expect(chapter).toContain("Czytać &lt;&amp;&gt; &quot;teraz&quot;");
    expect(chapter).not.toContain('href="javascript:');
    expect(chapter).not.toContain("2026-01-02");
    expect(chapter).not.toContain("undefined");
  });

  test("keeps a publisher's free-form date as escaped text, outside datetime", () => {
    const article = record({ publishedTime: "środa, 4 marca 2026 <rano> & później" });
    const entries = unzipEntries(buildEpubCollection([article], options));
    const chapter = text.decode(entries.get("OEBPS/chapter-001.xhtml"));
    expect(chapter).toContain('<p class="date">środa, 4 marca 2026 &lt;rano&gt; &amp; później</p>');
    expect(chapter).not.toContain("datetime=");
  });
});
