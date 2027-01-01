import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const METADATA_LISTING_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  ...modelNegativeControls(
    "formal/tla/document-sync/listing/DiscoveryPublication",
    `
    discovery-publication-without-lock | SerializePublication=FALSE | NeverSkip | A writer can commit its smaller position after the client has paged past another writer's larger position.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/listing/MetadataListingConvergence",
    `
    metadata-listing-watermark-before-debt | OweBeforeWatermark=FALSE | EvidenceRetained | A listing that advances the lane watermark past a row before owing its metadata read loses the only evidence of a lost hint when the process stops in between.
    metadata-listing-settles-stale-read | SettleOnlyIfUnchanged=FALSE | liveness:Converges | A read that started before a peer's hinted edit must not clear that hint with its older snapshot: the lane watermark may already have passed the row, and nothing re-lists it until the next connection.
    metadata-listing-resumed-pull-settles | SettleResumedPull=TRUE | liveness:Converges | A pass that resumes an earlier paginated pull stops at that pull's upper bound and must not clear a hint for a newer edit.
    `,
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/listing/MetadataListingConvergence",
    `
    metadata-listing-covers-by-content | CoverByProcessedCount=FALSE | liveness:DebtsSettle | A listing covered only by the updates whose content the client holds never counts a void update, so the read it owes can never settle and is owed again on every listing.
    `,
    "formal/tla/document-sync/listing/MetadataListingConvergenceVoids.cfg",
  ),
  ...modelNegativeControls(
    "formal/tla/document-sync/listing/MetadataListingConvergence",
    `
    metadata-listing-forgets-durable-debt | RestoreOnStart=FALSE | liveness:Converges | A debt written before a crash is never read if the store's first pass does not requeue it, because the lane watermark already passed the row.
    metadata-listing-no-relist-after-ack | RelistOnAcknowledge=FALSE | liveness:Converges | An edit whose hint was lost while disconnected or closed is found only by the re-list that follows an acknowledged connection.
    metadata-listing-reads-clean-empty-metadata | SkipCleanEmptyMetadata=FALSE | CleanEmptySkipsRead | Re-enqueuing metadata sync on an already-hydrated empty container (remoteVer = 0) because committed_version is unset owes a redundant read on every listing touch.
    `,
  ),
];
