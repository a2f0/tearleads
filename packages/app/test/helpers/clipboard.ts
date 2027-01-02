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

/**
 * Collects what is written to the clipboard, but lets no write finish before
 * `settle`, so a test can change what the page shows in between.
 */
export function holdClipboardWrites(restores: RestoreList) {
  const pending: Array<() => void> = [];
  const written: string[] = [];
  installClipboard(restores, {
    writeText: (value) => {
      written.push(value);
      return new Promise((resolve) => {
        pending.push(resolve);
      });
    },
  });
  return {
    settle: () => {
      for (const resolve of pending.splice(0)) resolve();
    },
    written,
  };
}
