import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const DEFERRED_TAIL_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/DeferredTailSettlement",
    `
    sync-publishes-before-durable-claim | RequireDurablePublication=FALSE | PublishedHistoryIsDurable | Publishing a rejected incoming candidate exposes text whose history is absent from the next local edit's durable basis.
    compaction-deletes-queued-update | CompactionSparesQueued=FALSE | WorkingAccountingSound | A queued update is also a history tail row; compaction that deletes it once a checkpoint covers it drops an unsent operation the marker already counts (#2522).
    deferred-tail-validates-malformed-deletion | ValidateDeletions=FALSE | action:InvalidResponseCannotAdvance | A malformed deletion response must be rejected like any other malformed response, never applied as an authoritative deletion.
    `,
  );
