import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const RESTART_PROBE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/RestartProbeConvergence",
    `
    restart-probe-drops-queued-request | KeepQueuedRequestAcrossFlight=FALSE | liveness:RequestEventuallyApplied | A finishing probe that clears a request queued while it was in flight never applies the newer remote version.
    restart-probe-declares-unready-tree | DeclareFromReadyTree=FALSE | OutstandingDeclarationCoversDocument | A known-containers declaration sent before the local tree is ready can omit the opened document, so its acknowledgement proves nothing.
    restart-probe-ack-arms-nothing | ArmProbeOnAck=FALSE | liveness:InterestRecoveryEventuallyCoversBaseline | An acknowledgement that records the recovery target without queuing a probe leaves the gap after reconnect unrecovered.
    restart-probe-abandoned-connect-keeps-deferral | ReleaseDeferredProbeOnAbandon=FALSE | liveness:RequestEventuallyApplied | A startup probe deferred to a connect attempt that ends without an acknowledgement never runs, so the restarted document stays stale.
    `,
  );
