import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTAINER_MOVE_REPLAY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/authoring/ContainerMoveReplay",
    `
    container-move-replay-rotates-applied-move | AdoptAppliedMove=FALSE | NoRedundantRotation | A replay after a lost result must settle from the verified head instead of signing a second rotation to the parent the server already holds (#2556).
    container-move-lost-result-waits-for-reload | RearmLostResult=FALSE | liveness:AcceptedMovesSettle | A move the server accepted but no pass settled must schedule its own replay, not wait for an unrelated write or a reload (#2556).
    container-move-failed-replay-drops-acceptance | ResumeAcceptedRetry=FALSE | liveness:AcceptedMovesSettle | A re-armed replay that fails before reaching the server, say on a projection read, must keep the accepted move's retries going (#2556).
    container-move-settles-on-local-claim | SettleOnLocalClaim=TRUE | SettleHasEvidence | Settling a queued move because the device already shows it at its destination leaves the server's placement unproven (#2556).
    `,
  );
