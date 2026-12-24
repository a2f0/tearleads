import type {
  EngineLocalIntentSummary,
  EnginePendingLocalIntentItem,
} from "@tearleads/core/engine-wasm";
import type { PendingWriteQueueOperation } from "../../workflows/container-contents/pendingWrites/pendingWritesTypes";

/**
 * The folder that has the item once its move is cancelled, or null if that is not
 * certain. The engine shows a refused document in its folder again (`shownIn`), and
 * keeps the first parent of a moved folder. Of a document that was moved twice, the
 * entry names only the folder in between.
 */
export function returnContainerIdOfMove(
  intent: EngineLocalIntentSummary,
  shownIn: string | null,
): string | null {
  if (intent.holdKind === "placement_reconciled") return shownIn;
  return intent.lane === "document.placement" ? null : intent.sourceContainerId;
}

/** What the write queue says about a move only. */
export function moveFields(
  intent: EnginePendingLocalIntentItem,
  shownIn: string | null,
): Pick<PendingWriteQueueOperation, "leaver" | "returnContainerId"> {
  return {
    leaver: intent.leaver,
    returnContainerId: returnContainerIdOfMove(intent, shownIn),
  };
}
