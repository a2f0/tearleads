import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const DISCOVERY_LANE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/DiscoveryLaneResumption",
    `
    discovery-lane-start-ignores-owed | ResumeOwedOnStart=FALSE | liveness:Converges | A start with a cached tree raises no hint for a lane the tree already holds, and its connect attempt may end without an acknowledgement, so a lane whose listing a reload cut short is never listed again unless the start resumes it.
    discovery-lane-resume-races-acknowledgement | DeferToAcknowledgement=FALSE | OwedListedOnce | The catch-up after an acknowledged connection lists every known lane, so a resume that lists the owed lanes while that attempt is pending lists each of them twice.
    discovery-lane-settles-on-receipt | SettleWithApply=FALSE | UnappliedLaneIsOwed | Settling a lane when its listing arrives, before the lane verifies and applies, leaves a settled lane without its documents when a reload lands in between.
    discovery-lane-forgets-deferred | OweDeferredListing=FALSE | UnappliedLaneIsOwed | A listing that deferred a document has not applied the lane's documents, so without a new request the lane would count as settled while one is missing.
    discovery-lane-unacknowledged-start-skips-tree-crawl | CatchUpSettledOnUnacknowledgedStart=FALSE | UnacknowledgedStartCoversMovedLanes | Issue #3291: without crawling the tree from its watermark on an unacknowledged start, a settled folder whose server row moved while the device was closed is left unowed and stale.
    discovery-lane-unacknowledged-session-never-polls | PollWhileUnacknowledged=FALSE | liveness:Converges | Issue #3291: a peer write committed after an unacknowledged start settles emits no hint and is never discovered without periodic watermarked catch-up while realtime stays unacknowledged.
    `,
  );
