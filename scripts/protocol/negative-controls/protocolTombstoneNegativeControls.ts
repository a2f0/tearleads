import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const TOMBSTONE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/ContainerTombstoneRecovery",
    `
    tombstone-purges-local-work | PreserveWork=FALSE | LocalWorkSurvives | Erasing work on an unsigned hint loses queued rename, creation, and move intent.
    tombstone-omits-descendant-fences | FenceAllRemoved=FALSE | LateProofNeverRestores | A cascade without descendant fences lets a pre-removal request resurrect a child.
    tombstone-trusts-unsigned-clock | IgnoreUnsignedClock=FALSE | ObservedLiveProofCanRestore | An unsigned future clock blocks a fresh verified proof of a still-live container.
    tombstone-allows-late-restore | UseGeneration=FALSE | LateProofNeverRestores | Ignoring generation changes accepts a proof fetched before a newer local removal.
    tombstone-reuses-fence-generation | RetainGeneration=FALSE | LateProofNeverRestores | Reusing a cleared fence generation admits an older response after another removal.
    tombstone-listing-lifts-fence | ListingOnlyAsks=FALSE | OnlyAVerifiedGrantShows | An unsigned listing that lifts the fence shows a folder without any verified access.
    `,
  );
