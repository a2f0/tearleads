import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SYNC_LANE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/SyncLaneConcurrency",
    `
    sync-backoff-never-expires | ExpireBackoff=FALSE | liveness:AllRequestsSettle | A failed retry cannot leave the coordinator permanently non-idle.
    sync-workers-exceed-bound | EnforceBound=FALSE | BoundedWorkers | Independent document work must remain bounded across a scope.
    sync-document-crosses-structural-barrier | EnforceBarrier=FALSE | StructuralBarrier | A queued structural pass must precede new document passes.
    sync-restarts-occupied-lane | EnforceExclusivity=FALSE | ExclusiveLane | A watchdog-abandoned callback still owns its lane until settlement.
    sync-completion-drops-trailing-request | PreserveTrailing=FALSE | action:TrailingRequestSurvives | A request arriving during a callback must survive its completion.
    sync-backoff-stalls-healthy-lanes | IsolateBackoff=FALSE | BackoffIsLocal | A failing document cannot make healthy document workers unavailable.
    sync-failed-structural-lane-blocks-documents | ReleaseBarrier=FALSE | BackoffIsLocal | A folder change that waits after a failure cannot hold documents back.
    `,
  );
