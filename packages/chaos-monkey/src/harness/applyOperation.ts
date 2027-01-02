import { accessHandlers } from "./accessHandlers";
import type { ChaosOperation } from "./chaosOperations";
import type { ChaosState } from "./chaosState";
import { deviceHandlers } from "./deviceHandlers";
import { faultHandlers } from "./faultHandlers";
import { fileHandlers } from "./fileHandlers";
import { noteHandlers } from "./noteHandlers";
import {
  type AnyOperationHandler,
  type OperationHandlers,
  SKIPPED,
} from "./operationHandler";
import { purgeHandlers } from "./purgeHandlers";
import { sendRestoredEdits } from "./restoredEdits";

const HANDLERS: OperationHandlers = {
  ...accessHandlers,
  ...deviceHandlers,
  ...faultHandlers,
  ...fileHandlers,
  ...noteHandlers,
  ...purgeHandlers,
};

function handlerOf({ kind }: ChaosOperation): AnyOperationHandler {
  return HANDLERS[kind];
}

/**
 * Whether `operation` means anything in `state`. A seeded run chooses among the
 * ones that do. A replay that was cut short skips the rest, such as an edit of a
 * note that it no longer creates.
 */
export function canApply(
  state: ChaosState,
  operation: ChaosOperation,
): boolean {
  return handlerOf(operation).canApply(state, operation);
}

/**
 * Applies `operation`, and then sends every refused edit whose writer may write
 * again. Returns whether `operation` meant anything in `state`.
 */
export async function applyOperation(
  state: ChaosState,
  operation: ChaosOperation,
): Promise<boolean> {
  if (!canApply(state, operation)) return false;
  const outcome = await handlerOf(operation).run(state, operation);
  if (outcome === SKIPPED) return false;
  for (const document of state.documents.values()) {
    await sendRestoredEdits(state.world, document);
  }
  return true;
}
