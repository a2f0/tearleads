import { afterEach } from "bun:test";
import { cleanup } from "@testing-library/react";

type Undo = (() => Promise<void> | void) | { readonly mockRestore: () => void };

/** Where a helper leaves what the test that called it has to undo. */
export interface RestoreList {
  readonly push: (...undo: Undo[]) => void;
}

/**
 * Undoes `steps`, the newest first. A step that fails does not keep the others
 * from running, because what one test leaves behind reaches other files.
 */
export async function undoAll(steps: readonly Undo[]): Promise<void> {
  const errors: unknown[] = [];
  for (const undo of steps.toReversed()) {
    try {
      // A spy is a function too, so what it can do decides, not its type.
      if ("mockRestore" in undo) undo.mockRestore();
      else await undo();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "What a test changed is not undone.");
  }
}

/**
 * After each test of a file, unmounts what the test rendered, then undoes what
 * it pushed here. Takes spies and functions. A test whose tree needs more than
 * `cleanup` to unmount says what does it, and how long that may take.
 */
export function undoAfterEach(
  unmount: Undo = cleanup,
  timeoutMs?: number,
): RestoreList {
  const pending: Undo[] = [];
  afterEach(() => undoAll([...pending.splice(0), unmount]), timeoutMs);
  return {
    push: (...undo) => {
      pending.push(...undo);
    },
  };
}
