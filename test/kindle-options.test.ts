import { beforeEach, expect, test } from "bun:test";

const target = process.env.POUCH_TARGET;
process.env.POUCH_TARGET = "chromium";
const { initializeKindle } = await import("../src/options/kindle");
if (target === undefined) delete process.env.POUCH_TARGET;
else process.env.POUCH_TARGET = target;

class Control {
  hidden = true;
  disabled = false;
  textContent = "";
  value = "";
  type = "password";
  select() {}
  click = async () => {};
  focus() {}
  addEventListener(_type: string, handler: () => Promise<void>) {
    this.click = handler;
  }
}

const ids = [
  "kindle",
  "kindle-method-group",
  "kindle-method",
  "kindle-native",
  "kindle-script",
  "script-url",
  "script-property",
  "script-key",
  "generate-key",
  "show-key",
  "connect-script",
  "restore-script",
  "kindle-address",
  "kindle-status",
  "enable-helper",
  "reload-pouch",
  "connect-gmail",
  "disconnect-gmail",
];
let ui: Record<string, Control>;
let os: string;
let grant: boolean;
let allowed: boolean;
let helperReady: boolean;
let reloaded: boolean;
let connected: boolean;
let script: boolean;
let owner: string | undefined;
let changes: unknown[];

const id = "A".repeat(26);
const recipient = "test@kindle.com";
const permission = { permissions: ["nativeMessaging"] };

beforeEach(() => {
  ui = Object.fromEntries(ids.map((key) => [key, new Control()]));
  os = "win";
  grant = allowed = helperReady = reloaded = connected = script = false;
  changes = [];
  owner = "articles:local";
  Object.assign(globalThis, {
    document: {
      getElementById: (key: string) => ui[key],
      querySelector: (selector: string) => ui[selector.slice(1)],
    },
    browser: {
      storage: { sync: { get: async () => ({ backend: "bookmarks" }) } },
      runtime: {
        getPlatformInfo: async () => ({ os }),
        reload: () => {
          reloaded = true;
        },
        sendMessage: async (message: { type: string }) => {
          if (message.type === "getKindleStatus")
            return {
              success: true,
              owner,
              helperReady,
              connected,
              script,
              ...(connected ? { id, recipient, sender: "user@example.org" } : {}),
            };
          changes.push(message);
          script = message.type === "connectKindleScript";
          connected = script || message.type === "connectKindle";
          return { success: true };
        },
      },
      permissions: {
        getAll: async () => ({ origins: ["https://images.test/*", "*://*/*"] }),
        contains: async () => allowed,
        request: async (options: unknown) => {
          changes.push(options);
          return (allowed = grant);
        },
        remove: async (options: unknown) => {
          changes.push(options);
          allowed = false;
          return true;
        },
      },
    },
  });
});

async function useHelper() {
  const refresh = await initializeKindle();
  ui["kindle-method"].value = "native";
  await ui["kindle-method"].click();
  return refresh;
}

test("Apps Script works without native messaging and asks for only its own sites on click", async () => {
  os = "linux";
  const refresh = await initializeKindle();
  expect(ui.kindle.hidden).toBe(false);
  expect(ui["kindle-method-group"].hidden).toBe(true);
  expect(ui["enable-helper"].hidden).toBe(true);
  expect(ui["connect-script"].hidden).toBe(false);
  await ui["generate-key"].click();
  const secret = ui["script-key"].value;
  const property = ui["script-property"].value;
  expect(secret).toMatch(/^[a-f0-9]{64}$/);
  expect(property).toMatch(/^POUCH_[a-f0-9]{12}$/);
  ui["script-url"].value = "https://example.org/macros/s/test/exec";
  await ui["connect-script"].click();
  expect(changes).toEqual([]);
  const url = `https://script.google.com/macros/s/${"a".repeat(32)}/exec`;
  ui["script-url"].value = url;
  const sites = {
    origins: ["https://script.google.com/*", "https://script.googleusercontent.com/*"],
  };
  await ui["connect-script"].click();
  expect(changes).toEqual([sites]);
  expect(ui["kindle-status"].textContent).toContain("Permission denied");
  grant = true;
  const pending = ui["connect-script"].click();
  expect(changes).toEqual([sites, sites]);
  await pending;
  expect(changes[2]).toEqual({
    type: "connectKindleScript",
    payload: { owner, config: { url, property }, secret },
  });
  expect(ui["script-key"].value).toBe("");
  expect(ui["kindle-script"].hidden).toBe(true);
  expect(ui["kindle-status"].textContent).toContain(recipient);
  allowed = false;
  await refresh?.();
  expect(ui["restore-script"].hidden).toBe(false);
  await ui["restore-script"].click();
  expect(changes[3]).toEqual(sites);
  expect(ui["restore-script"].hidden).toBe(true);
  await ui["disconnect-gmail"].click();
  expect(changes).not.toContainEqual(permission);
});

test("both delivery methods stay disabled for remote-only backends", async () => {
  owner = undefined;
  await useHelper();
  expect(ui["connect-script"].disabled).toBe(true);
  expect(ui["enable-helper"].disabled).toBe(true);
  expect(ui["kindle-address"].disabled).toBe(true);
  expect(ui["kindle-status"].textContent).toContain("local article copies");
  expect(changes).toEqual([]);
});

test("request optional access on click and offer a reload only if the worker has stale bindings", async () => {
  const refresh = await useHelper();
  expect(changes).toEqual([]);
  await ui["enable-helper"].click();
  expect(ui["kindle-status"].textContent).toContain("Permission denied");
  expect(ui["connect-gmail"].hidden).toBe(true);
  grant = true;
  await ui["enable-helper"].click();
  expect(ui["reload-pouch"].hidden).toBe(false);
  expect(ui["kindle-address"].disabled).toBe(true);
  expect(reloaded).toBe(false);
  await ui["reload-pouch"].click();
  expect(reloaded).toBe(true);
  helperReady = true;
  await refresh?.();
  expect(ui["reload-pouch"].hidden).toBe(true);
  expect(ui["connect-gmail"].hidden).toBe(false);
  expect(changes).toEqual([permission, permission]);
});

test("reopening settings after a native grant resumes the Windows setup", async () => {
  allowed = helperReady = true;
  await initializeKindle();
  expect(ui["kindle-method"].value).toBe("native");
  expect(ui["connect-gmail"].hidden).toBe(false);
  expect(ui["kindle-script"].hidden).toBe(true);
});

test("check the address before sign-in and release the permission upon disconnect", async () => {
  grant = helperReady = true;
  await useHelper();
  await ui["enable-helper"].click();
  ui["kindle-address"].value = "test@example.org";
  await ui["connect-gmail"].click();
  expect(ui["kindle-status"].textContent).toContain("valid @kindle.com");
  expect(changes).toEqual([permission]);
  ui["kindle-address"].value = " test@Kindle.COM ";
  await ui["connect-gmail"].click();
  expect(ui["kindle-address"].disabled).toBe(true);
  expect(ui["kindle-status"].textContent).toContain("user@example.org");
  await ui["disconnect-gmail"].click();
  expect(ui["kindle-address"].value).toBe("");
  expect(allowed).toBe(false);
  expect(changes).toEqual([
    permission,
    { type: "connectKindle", payload: { owner, recipient } },
    { type: "disconnectKindle", payload: { id } },
    permission,
    { origins: ["https://images.test/*"] },
  ]);
});
