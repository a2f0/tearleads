import type { RestoreList } from "./undoAfterEach";

/** Gives the page this clipboard, or none at all, until the test ends. */
export function installClipboard(
  restores: RestoreList,
  clipboard: Pick<Clipboard, "writeText"> | undefined,
): void {
  const original = Object.getOwnPropertyDescriptor(
    Navigator.prototype,
    "clipboard",
  );
  Object.defineProperty(Navigator.prototype, "clipboard", {
    configurable: true,
    get: () => clipboard,
  });
  restores.push(() => {
    if (original) {
      Object.defineProperty(Navigator.prototype, "clipboard", original);
    } else {
      Reflect.deleteProperty(Navigator.prototype, "clipboard");
    }
  });
}

/**
 * Collects what is written to the clipboard until the test ends, so a test can
 * assert the stored value reached it rather than the mask shown in its place.
 */
export function recordClipboardWrites(restores: RestoreList): string[] {
  const written: string[] = [];
  installClipboard(restores, {
    writeText: async (value) => {
      written.push(value);
    },
  });
  return written;
}
