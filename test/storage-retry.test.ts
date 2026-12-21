import { expect, test } from "bun:test";

// The stopped state cannot be reset, so the failing case runs last.
test("a local write that fails in passing is repeated; one that keeps failing stops Pouch", async () => {
  let failures = 0;
  let calls = 0;
  const stored: Record<string, unknown> = {};
  const original = Object.getOwnPropertyDescriptor(globalThis, "browser");
  Object.assign(globalThis, {
    browser: {
      storage: {
        local: {
          set: async (values: Record<string, unknown>) => {
            calls++;
            if (failures-- > 0) throw new Error("An unexpected error occurred");
            Object.assign(stored, values);
          },
        },
      },
    },
  });
  const { getStorageDiagnostic, setLocal } = await import("../src/utils/fatal-storage");

  failures = 1;
  await setLocal("save", { a: 1 });
  expect(stored).toEqual({ a: 1 });
  expect(getStorageDiagnostic()).toBeUndefined();

  failures = Infinity;
  calls = 0;
  await expect(setLocal("save", { a: 2 })).rejects.toThrow("Pouch stopped");
  expect(calls).toBe(3);
  if (original) Object.defineProperty(globalThis, "browser", original);
  else Reflect.deleteProperty(globalThis, "browser");
});
