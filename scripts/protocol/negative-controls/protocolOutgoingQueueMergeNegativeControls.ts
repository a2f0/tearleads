import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const OUTGOING_QUEUE_MERGE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/OutgoingQueueMerge",
    `
    outgoing-merge-reuses-update-id | MergeReusesId=TRUE | NoLostLocalOps | A merged row that keeps a member's update id is settled by another runtime's in-flight copy of that member, dropping the newer operations it absorbed (#2851).
    outgoing-merge-across-checkpoint | MergeAcrossCheckpoint=TRUE | MergedRowKeepsPosition | Merging rows on both sides of a queued outbox row moves later operations ahead of it (#2851).
    outgoing-merge-across-span-gap | MergeAcrossGap=TRUE | MergedRowHoldsExactOps | A run with a per-peer span gap exports the gap's operations too, so the merged row no longer holds exactly its members' operations (#2851).
    `,
  );
