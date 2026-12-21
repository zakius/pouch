import { expect, test } from "bun:test";
import firefox from "../src/manifest.json" with { type: "json" };
import chromium from "../src/chromium/manifest.json" with { type: "json" };

// Both builds run the same code, so a permission added to one manifest only
// fails at runtime in the other browser.
test("Firefox and Chromium manifests ask for the same permissions", () => {
  // Chromium caps storage.local at 10 MB without it; Firefox has no cap and would prompt for it.
  expect([...chromium.permissions].sort()).toEqual(
    [...firefox.permissions, "unlimitedStorage"].sort(),
  );
  expect([...chromium.optional_host_permissions].sort()).toEqual(
    [...firefox.optional_permissions].sort(),
  );
});
