import type { RestoreList } from "./undoAfterEach";

/**
 * Collects what is written to the clipboard until the test ends, so a test can
 * assert the stored value reached it rather than the mask shown in its place.
 */
export function recordClipboardWrites(restores: RestoreList): string[] {
  const original = Object.getOwnPropertyDescriptor(
    Navigator.prototype,
    "clipboard",
  );
  const written: string[] = [];
  Object.defineProperty(Navigator.prototype, "clipboard", {
    configurable: true,
    get: () => ({
      writeText: async (value: string) => {
        written.push(value);
      },
    }),
  });
  restores.push(() => {
    if (original) {
      Object.defineProperty(Navigator.prototype, "clipboard", original);
    } else {
      Reflect.deleteProperty(Navigator.prototype, "clipboard");
    }
  });
  return written;
}
