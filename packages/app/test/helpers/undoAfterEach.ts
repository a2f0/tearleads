import { afterEach } from "bun:test";
import { cleanup } from "@testing-library/react";

type Undo = (() => Promise<void> | void) | { readonly mockRestore: () => void };

/** Where a helper leaves what the test that called it has to undo. */
export interface RestoreList {
  readonly push: (...restores: Array<() => void>) => void;
}

/**
 * After each test of a file, unmounts what the test rendered, then undoes what
 * it pushed here, the newest first. Takes spies and functions.
 */
export function undoAfterEach(): { push: (...undo: Undo[]) => void } {
  const pending: Undo[] = [];
  afterEach(async () => {
    cleanup();
    for (const undo of pending.splice(0).reverse()) {
      // A spy is a function too, so what it can do decides, not its type.
      if ("mockRestore" in undo) undo.mockRestore();
      else await undo();
    }
  });
  return {
    push: (...undo) => {
      pending.push(...undo);
    },
  };
}
