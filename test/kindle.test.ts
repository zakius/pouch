import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { handleKindle, isKindlePage, popupKindleId } from "../src/background/kindle";
import { InvalidRequest, parseRuntimeMessage } from "../src/background/runtime-message";
import { POUCH_ID } from "../src/utils/chromium";
import * as store from "../src/utils/content-store";
import { KINDLE_KEY, KINDLE_LIMIT, KINDLE_UNKNOWN } from "../src/utils/kindle";

const owner = "articles:local";
const id = "A".repeat(26);
const recipient = "test.reader@kindle.com";
const sender = "fake@example.org";
const pairing = { id, owner, recipient, sender };
const payload = { owner, id, fileName: "Book.epub", epub: "AQID" };
const send = { type: "sendToKindle", payload } as const;
const connect = { type: "connectKindle", payload: { owner, recipient } } as const;
let current: string | undefined;
let granted: boolean;
let local: Record<string, unknown>;
let requests: object[];
let reply: (request: { type: string }) => object | undefined;
let check: ReturnType<typeof spyOn<typeof store, "checkContentOwner">>;

function nativePort() {
  const messages = new Set<(value: object) => void>();
  const disconnects = new Set<() => void>();
  return {
    onMessage: {
      addListener: (fn: (value: object) => void) => messages.add(fn),
      removeListener: (fn: (value: object) => void) => messages.delete(fn),
    },
    onDisconnect: {
      addListener: (fn: () => void) => disconnects.add(fn),
      removeListener: (fn: () => void) => disconnects.delete(fn),
    },
    postMessage: (msg: { type: string }) => {
      requests.push(msg);
      queueMicrotask(() => {
        const answer = reply(msg);
        if (answer) messages.forEach((handler) => handler(answer));
        else disconnects.forEach((handler) => handler());
      });
    },
    disconnect: () => {},
  };
}

beforeEach(() => {
  current = owner;
  granted = true;
  local = { [KINDLE_KEY]: pairing };
  requests = [];
  reply = ({ type }) => ({ status: type === "prepare" ? "ready" : "sent" });
  check = spyOn(store, "checkContentOwner").mockResolvedValue(undefined);
  Object.assign(globalThis, {
    browser: {
      runtime: {
        id: POUCH_ID,
        getURL: (path: string) => `chrome-extension://${POUCH_ID}/${path}`,
        connectNative: nativePort,
        sendNativeMessage: async (_name: string, message: object) => {
          requests.push(message);
          return { status: "disconnected" };
        },
      },
      permissions: { contains: async () => granted },
      storage: {
        local: {
          get: async () => ({ ...local }),
          set: async (data: object) => Object.assign(local, data),
          remove: async (key: string) => delete local[key],
        },
      },
    },
  });
});
afterEach(() => check.mockRestore());

test("the native host matches Pouch and only the intended extension pages qualify", async () => {
  const url = browser.runtime.getURL("popup/popup.html");
  expect(await Bun.file("kindle/host.go").text()).toContain(`"chrome-extension://${POUCH_ID}/"`);
  expect(isKindlePage({ id: POUCH_ID, url }, "popup")).toBe(true);
  expect(isKindlePage({ id: POUCH_ID, url }, "options")).toBe(false);
  expect(isKindlePage({ id: "another", url }, "popup")).toBe(false);
  expect(isKindlePage({ id: POUCH_ID, url: "https://example.org" }, "popup")).toBe(false);
});

test("only one Kindle mailbox can be configured, and the send request cannot override it", () => {
  expect(parseRuntimeMessage(connect)).toEqual(connect);
  for (const bad of [
    "@kindle.com",
    "a@invalid.com",
    "a@kindle.com,b@kindle.com",
    "a@kindle.com\r\nCc: " + recipient,
  ]) {
    expect(() => parseRuntimeMessage({ ...connect, payload: { owner, recipient: bad } })).toThrow(
      InvalidRequest,
    );
  }
  expect(
    parseRuntimeMessage({ ...send, payload: { ...payload, recipient: "other@kindle.com" } }),
  ).toEqual(send);
  for (const bad of [
    { fileName: "Book.txt" },
    { epub: "" },
    { epub: "A".repeat(Math.ceil(KINDLE_LIMIT / 3) * 4 + 1) },
    { id: "invalid" },
  ]) {
    expect(() => parseRuntimeMessage({ ...send, payload: { ...payload, ...bad } })).toThrow(
      InvalidRequest,
    );
  }
});

test("the last base64 block counts toward the exact 25 MB attachment limit", () => {
  const full = "A".repeat(Math.ceil(KINDLE_LIMIT / 3) * 4 - 2);
  const parse = (tail: string) =>
    parseRuntimeMessage({ ...send, payload: { ...payload, epub: full + tail } });
  expect(parse("==").type).toBe("sendToKindle");
  for (const tail of ["A=", "AA", "="]) expect(() => parse(tail)).toThrow(InvalidRequest);
});

test("a local connection belongs to the saved account and contains no OAuth credentials", async () => {
  local = {};
  expect(await popupKindleId(owner)).toBeUndefined();
  reply = () => ({ status: "connected", id, sender, refreshToken: "secret" });
  expect(await handleKindle(connect, () => owner)).toEqual({ success: true });
  expect(requests).toEqual([{ type: "connect", recipient }]);
  expect(local).toEqual({ [KINDLE_KEY]: pairing });
  expect(await popupKindleId(owner)).toBe(id);
  expect(await popupKindleId("another")).toBeUndefined();
  const other = await handleKindle({ type: "getKindleStatus" }, () => "another");
  expect(other.connected).toBe(true);
  expect(other.sender).toBeUndefined();
  expect(other.recipient).toBeUndefined();
  reply = () => ({ status: "localOnly" });
  const disconnected = await handleKindle(
    { type: "disconnectKindle", payload: { id } },
    () => owner,
  );
  expect(disconnected.warning).toContain("revoke");
  expect(local).toEqual({});
  expect(await popupKindleId(owner)).toBeUndefined();
});

test("only one upload runs and the body waits for the account check after refresh", async () => {
  const first = handleKindle(send, () => current);
  expect((await handleKindle(send, () => current)).error).toContain("in progress");
  expect(await first).toEqual({ success: true });
  expect(check).toHaveBeenCalledWith(owner);
  expect(requests).toEqual([
    { type: "prepare", id, recipient },
    { type: "send", fileName: payload.fileName, epub: payload.epub },
  ]);
});

test("revoked permission hides the action and prevents any native request", async () => {
  granted = false;
  expect(await popupKindleId(owner)).toBeUndefined();
  expect((await handleKindle(send, () => owner)).error).toContain("permission");
  expect(requests).toEqual([]);
});

test("an account change during consent discards the new grant without saving either address", async () => {
  local = {};
  reply = () => {
    current = "other";
    return { status: "connected", id, sender };
  };
  expect((await handleKindle(connect, () => current)).error).toContain("changed");
  expect(requests).toEqual([
    { type: "connect", recipient },
    { type: "disconnect", id },
  ]);
  expect(local).toEqual({});
});

test("stale popups and settings cannot send or disconnect a different pairing", async () => {
  const stale = "C".repeat(26);
  for (const message of [
    { type: "disconnectKindle", payload: { id: stale } },
    { ...send, payload: { ...payload, id: stale } },
    { ...send, payload: { ...payload, owner: "other" } },
    connect,
  ] as const) {
    expect((await handleKindle(message, () => owner)).error).toContain("changed");
  }
  expect(requests).toEqual([]);
  expect(local).toEqual({ [KINDLE_KEY]: pairing });
});

test("a changed account, stored owner or connection prevents transfer to the native host", async () => {
  for (const change of [
    () => {
      current = "other";
    },
    () => {
      local[KINDLE_KEY] = { ...pairing, id: "B".repeat(26) };
    },
    () => {
      local[KINDLE_KEY] = { ...pairing, recipient: "another@kindle.com" };
    },
    () => {
      granted = false;
    },
    () => {
      check.mockRejectedValueOnce(new store.ContentOwnerChanged());
    },
  ]) {
    current = owner;
    granted = true;
    local[KINDLE_KEY] = pairing;
    reply = () => {
      change();
      return { status: "ready" };
    };
    expect((await handleKindle(send, () => current)).error).toContain("changed");
  }
  expect(requests).toEqual(Array(5).fill({ type: "prepare", id, recipient }));
});

test("lost responses after submission are uncertain and are never retried", async () => {
  reply = ({ type }) => (type === "prepare" ? { status: "ready" } : undefined);
  expect(await handleKindle(send, () => owner)).toEqual({ error: KINDLE_UNKNOWN });
  expect(requests).toHaveLength(2);
});

test("failed refresh and unavailable helper give actionable errors without uploading", async () => {
  reply = () => ({ status: "auth", details: "sensitive provider message" });
  const failed = await handleKindle(send, () => owner);
  expect(failed.error).toContain("reconnect");
  expect(failed.error).not.toContain("sensitive");
  reply = () => undefined;
  expect((await handleKindle(send, () => owner)).error).toContain("Windows helper");
  expect(requests.map((r) => Object.keys(r))).toEqual([
    ["type", "id", "recipient"],
    ["type", "id", "recipient"],
  ]);
});
