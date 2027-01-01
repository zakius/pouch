import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { createHmac } from "node:crypto";
import { runInNewContext } from "node:vm";
import * as keys from "../src/background/kindle-key";
import { handleKindle, popupKindleId } from "../src/background/kindle";
import { parseRuntimeMessage } from "../src/background/runtime-message";
import * as content from "../src/utils/content-store";
import { buildEpub, buildEpubCollection } from "../src/utils/epub";
import { KINDLE_KEY, KINDLE_UNKNOWN, SCRIPT_PERMISSION } from "../src/utils/kindle";

const source = await Bun.file("kindle/apps-script/Code.gs").text();
const owner = "articles:local";
const sender = "fake@example.org";
const recipient = "test@kindle.com";
const property = "POUCH_laptop";
const secret = "1a".repeat(32);
const url = `https://script.google.com/macros/s/${"A".repeat(36)}/exec`;
const config = { url, property };
const pair = { type: "connectKindleScript", payload: { owner, secret, config } } as const;
const article = {
  title: "Łąki i góry",
  url: "https://example.org",
  capturedAt: "2026-03-01T22:30:45Z",
  text: "Article",
  html: "<p>Article</p>",
};
const book = buildEpub(article).toBase64();
const collection = buildEpubCollection([article, article], {
  title: "Książka",
  createdAt: new Date(),
}).toBase64();
let active: string;
let allowed: boolean;
let local: Record<string, unknown>;
let stored: Parameters<typeof keys.saveScriptKey>[0] | undefined;
let properties: Map<string, string>;
let uploads: string[];
let requests: string[];
let respond: (body: string) => string;
let script: (body: string) => string;
let failAfterSend: boolean;
let locked: boolean;

// Run the actual deployable script against local stand-ins for Google's services.
beforeEach(() => {
  active = owner;
  allowed = true;
  local = {};
  stored = undefined;
  properties = new Map([
    ["KINDLE_ADDRESS", recipient],
    [property, secret],
    ["POUCH_other", "b".repeat(64)],
  ]);
  uploads = [];
  requests = [];
  failAfterSend = locked = false;
  const post = runInNewContext(source + "\ndoPost", {
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (name: string) => properties.get(name) ?? null,
        setProperty: (name: string, value: string) => properties.set(name, value),
        deleteProperty: (name: string) => properties.delete(name),
      }),
    },
    Session: { getEffectiveUser: () => ({ getEmail: () => sender }) },
    LockService: { getScriptLock: () => ({ tryLock: () => !locked, releaseLock() {} }) },
    ContentService: {
      MimeType: { JSON: "application/json" },
      createTextOutput: (s: string) => ({ setMimeType: () => s }),
    },
    Utilities: {
      Charset: { UTF_8: "UTF-8" },
      computeHmacSha256Signature: (s: string, key: string) =>
        createHmac("sha256", key).update(s).digest(),
      base64Encode: (b: Buffer) => b.toString("base64"),
      base64Decode: (s: string) => Array.from(new Int8Array(Buffer.from(s, "base64"))),
      newBlob: (text: string, type: string) => ({ type, text }),
    },
    Gmail: {
      Users: {
        Messages: {
          send: (_metadata: object, user: string, media: { type: string; text: string }) => {
            if (
              user !== "me" ||
              media.type !== "message/rfc822" ||
              !properties.has("RECENT_REQUESTS")
            )
              throw new Error("Missing send guard");
            uploads.push(media.text);
            if (failAfterSend) throw new Error("private provider details");
            return { id: "fake" };
          },
        },
      },
    },
  });
  script = (contents) => post({ postData: { contents } });
  respond = script;
  spyOn(keys, "saveScriptKey").mockImplementation(async (pairing) => {
    stored = pairing;
  });
  spyOn(keys, "readScriptKey").mockImplementation(async (id) =>
    stored?.id === id ? stored.key : undefined,
  );
  spyOn(keys, "removeScriptKey").mockImplementation(async () => {
    stored = undefined;
  });
  spyOn(content, "checkContentOwner").mockResolvedValue(undefined);
  Object.assign(globalThis, {
    browser: {
      runtime: {},
      storage: {
        local: {
          get: async () => ({ ...local }),
          set: async (data: object) => Object.assign(local, data),
          remove: async (name: string) => delete local[name],
        },
      },
      permissions: {
        contains: async (permission: object) => allowed && permission === SCRIPT_PERMISSION,
      },
    },
    fetch: async (target: string, init: RequestInit) => {
      if (
        target !== url ||
        init.method !== "POST" ||
        init.credentials !== "omit" ||
        init.cache !== "no-store" ||
        init.referrerPolicy !== "no-referrer" ||
        typeof init.body !== "string"
      )
        throw new Error("Insecure request");
      requests.push(init.body);
      const body = respond(init.body);
      return {
        ok: true,
        url: "https://script.googleusercontent.com/receipt",
        json: async () => JSON.parse(body),
      };
    },
  });
});
afterEach(() => mock.restore());

async function connect() {
  expect(await handleKindle(pair, () => active)).toEqual({ success: true });
  const id = await popupKindleId(owner);
  expect(id).toBeDefined();
  return id!;
}
const send = (id: string, epub = book, fileName = "Łąki i góry.epub") =>
  handleKindle({ type: "sendToKindle", payload: { id, owner, epub, fileName } }, () => active);
const disconnect = (id: string) =>
  handleKindle({ type: "disconnectKindle", payload: { id } }, () => active);

test("the web app declares only sender identification and sending through the Gmail API", async () => {
  const manifest = await Bun.file("kindle/apps-script/appsscript.json").json();
  expect(manifest.oauthScopes).toEqual([
    "https://www.googleapis.com/auth/gmail.send",
    "https://www.googleapis.com/auth/userinfo.email",
  ]);
  expect(manifest.dependencies.enabledAdvancedServices).toEqual([
    { userSymbol: "Gmail", serviceId: "gmail", version: "v1" },
  ]);
});

test("only production Apps Script deployments and valid profile properties can be paired", () => {
  expect(parseRuntimeMessage(pair)).toEqual(pair);
  for (const bad of [
    url + "?key=x",
    url + "#x",
    url.replace("https", "http"),
    url.replace("google.com", "google.com.bad.test"),
    url.replace("exec", "dev"),
    url.replace("/s/", "/s/../"),
  ]) {
    expect(() =>
      parseRuntimeMessage({
        ...pair,
        payload: { ...pair.payload, config: { property, url: bad } },
      }),
    ).toThrow();
  }
  for (const bad of [{ secret: "short" }, { config: { url, property: "KINDLE_ADDRESS" } }])
    expect(() => parseRuntimeMessage({ ...pair, payload: { ...pair.payload, ...bad } })).toThrow();
});

test("pairing signs a check only and never exposes the profile secret in storage, status or requests", async () => {
  const id = await connect();
  expect(uploads).toHaveLength(0);
  expect(stored?.key.extractable).toBe(false);
  expect(local).toEqual({ [KINDLE_KEY]: { id, owner, sender, recipient, script: config } });
  const status = await handleKindle({ type: "getKindleStatus" }, () => owner);
  expect(status).toMatchObject({ connected: true, script: true, sender, recipient, property });
  expect(JSON.stringify([requests, status, local])).not.toContain(secret);
  expect(await popupKindleId("another")).toBeUndefined();
  const other = await handleKindle({ type: "getKindleStatus" }, () => "another");
  expect(other.sender).toBeUndefined();
  expect(other.property).toBeUndefined();
  expect((await disconnect(id)).success).toBe(true);
  expect(properties.has(property)).toBe(false);
  expect(properties.has("POUCH_other")).toBe(true);
  expect(stored).toBeUndefined();
  expect(local).toEqual({});
  expect(await popupKindleId(owner)).toBeUndefined();
});

test("losing the account during pairing discards the local key without revoking a script property", async () => {
  respond = (body) => {
    active = "another";
    return script(body);
  };
  expect((await handleKindle(pair, () => active)).error).toContain("changed");
  expect(stored).toBeUndefined();
  expect(local).toEqual({});
  expect(properties.get(property)).toBe(secret);
  expect(uploads).toHaveLength(0);
});

test("a missing or revoked key blocks uploads and can be removed locally", async () => {
  const id = await connect();
  properties.delete(property);
  expect((await send(id)).error).toContain("Cannot verify");
  stored = undefined;
  expect(await popupKindleId(owner)).toBeUndefined();
  expect((await send(id)).error).toContain("local Apps Script key");
  expect(requests).toHaveLength(2);
  expect((await disconnect(id)).warning).toContain(property);
  expect(local).toEqual({});
  expect(uploads).toHaveLength(0);
});

test("single and multi-chapter EPUBs reach only the pinned address with their original bytes", async () => {
  const id = await connect();
  for (const epub of [book, collection]) {
    expect(await send(id, epub)).toEqual({ success: true });
    const mime = uploads.at(-1)!;
    expect(mime).toContain(`From: ${sender}\r\nTo: ${recipient}\r\n`);
    expect(mime).toMatch(/\r\nDate: .* \+0000\r\n/);
    expect(mime).toContain("filename*=UTF-8''%C5%81%C4%85ki%20i%20g%C3%B3ry.epub");
    const attachment = mime
      .split("Content-Transfer-Encoding: base64\r\n\r\n")[1]
      .split("--pouch-book--")[0];
    expect(attachment.replaceAll("\r\n", "")).toBe(epub);
    expect(requests.at(-1)).not.toContain(secret);
    expect(JSON.parse(script(requests.at(-1)!))[2]).toBe("unknown");
  }
  expect(uploads).toHaveLength(2);
});

test("MIME filenames stay valid for ASCII, truncated emoji and long Unicode titles", async () => {
  const id = await connect();
  for (const [file, header] of [
    ["Pouch-2026-03-01.epub", 'filename="Pouch-2026-03-01.epub"'],
    ["Books\ud83d.epub", "filename*=UTF-8''Books_.epub"],
    ["山".repeat(120) + ".epub", 'filename="Pouch.epub"'],
  ]) {
    expect(await send(id, book, file)).toEqual({ success: true });
    expect(uploads.at(-1)).toContain(`Content-Disposition: attachment; ${header}\r\n`);
  }
});

test("wrong keys, invalid receipts, expired timestamps and tampered uploads fail closed", async () => {
  properties.set(property, "f".repeat(64));
  expect((await handleKindle(pair, () => active)).error).toContain("Cannot verify");
  properties.set(property, secret);
  const id = await connect();
  respond = () => script(requests[1]);
  expect((await send(id)).error).toContain("Cannot verify");
  respond = (body) => {
    const data = JSON.parse(script(body));
    data[4] = "changed@kindle.com";
    return JSON.stringify(data);
  };
  expect((await send(id)).error).toContain("Cannot verify");
  respond = (body) => script(body.replace("Łąki", "Books"));
  expect((await send(id)).error).toEqual(KINDLE_UNKNOWN);
  const stale = JSON.parse(requests.at(-1)!);
  stale.pop();
  stale[4] = Date.now() - 150_000;
  const tag = createHmac("sha256", secret).update(JSON.stringify(stale)).digest("base64");
  expect(script(JSON.stringify([...stale, tag]))).toBe("null");
  expect(uploads).toHaveLength(0);
});

test("revoked access or a changed account, script or recipient prevents sending any book", async () => {
  const id = await connect();
  properties.set("KINDLE_ADDRESS", "other@kindle.com");
  expect((await send(id)).error).toContain("recipient changed");
  properties.set("KINDLE_ADDRESS", recipient);
  respond = (body) => {
    active = "new";
    return script(body);
  };
  expect((await send(id)).error).toContain("changed");
  active = owner;
  respond = (body) => {
    local[KINDLE_KEY] = {
      id,
      owner,
      sender,
      recipient,
      script: { ...config, property: "POUCH_other" },
    };
    return script(body);
  };
  expect((await send(id)).error).toContain("changed");
  allowed = false;
  expect(await popupKindleId(owner)).toBeUndefined();
  expect((await send(id)).error).toContain("access");
  expect((await disconnect(id)).warning).toContain("locally");
  expect(stored).toBeUndefined();
  expect(local).toEqual({});
  expect(requests.every((body) => JSON.parse(body)[1] === "check")).toBe(true);
});

test("the script rejects invalid files, header injection and recipient changes during upload", async () => {
  const id = await connect();
  for (const data of ["AQID", "A".repeat(600), book.slice(0, -4) + "ABCD"]) {
    expect((await send(id, data)).error).toContain("Invalid");
  }
  expect((await send(id, book, "evil\r\nBcc: other@example.org.epub")).error).toContain("Invalid");
  locked = true;
  expect((await send(id)).error).toBe(KINDLE_UNKNOWN);
  locked = false;
  respond = (body) => {
    if (JSON.parse(body)[1] === "send") properties.set("KINDLE_ADDRESS", "other@kindle.com");
    return script(body);
  };
  expect((await send(id)).error).toContain("changed");
  expect(uploads).toHaveLength(0);
});

test("after a lost Gmail response the signed upload cannot be replayed", async () => {
  const id = await connect();
  failAfterSend = true;
  expect(await send(id)).toEqual({ error: KINDLE_UNKNOWN });
  expect(requests).toHaveLength(3);
  expect(JSON.parse(script(requests[2]))[2]).toBe("unknown");
  expect(uploads).toHaveLength(1);
});
