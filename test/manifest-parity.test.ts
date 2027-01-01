import { expect, test } from "bun:test";
import firefox from "../src/manifest.json" with { type: "json" };
import chromium from "../src/chromium/manifest.json" with { type: "json" };

// Both builds run the same code, so a permission added to one manifest only
// fails at runtime in the other browser.
test("Firefox and Chromium manifests ask for the same permissions", () => {
  // `scripting` is Chromium MV3 only; Firefox MV2 injects via tabs.executeScript.
  // `unlimitedStorage` is Chromium-only: Firefox has no storage cap and would
  // prompt for the permission, while the IndexedDB content store needs no
  // unlimited quota there.
  expect([...chromium.permissions].sort()).toEqual(
    [...firefox.permissions, "scripting", "unlimitedStorage"].sort(),
  );
  expect([...chromium.optional_host_permissions].sort()).toEqual(
    [...firefox.optional_permissions].sort(),
  );
  // Only the Windows helper needs Native Messaging. Ask on demand in Chromium.
  expect(chromium.optional_permissions).toEqual(["nativeMessaging"]);
});
