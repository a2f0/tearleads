import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SESSION_RETRY_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/identity/SessionRetryIdentity",
    `
    session-retry-refuses-pending-renewal | JoinPendingRenewal=FALSE | HonestRenewalReplays | Concurrent requests must join renewal after its token is installed but before its callback completes (#2485 finding 3).
    session-retry-blind-token-change | RequireKnownReplacement=FALSE, RecheckDispatch=FALSE | RetryKeepsActor | An expired request must not execute under a replacement identity (#2485 finding 3).
    session-retry-renewal-switch | BindRenewalCompletion=FALSE | RetryKeepsActor | An expired request must not execute under a replacement identity (#2485 finding 3).
    session-retry-notification-switch | RecheckDispatch=FALSE | RetryKeepsActor | An expired request must not execute under a replacement identity (#2485 finding 3).
    session-retry-retired-caller | RecheckCallerScope=FALSE | RetiredCallersNeitherRenewNorReplay | A request whose callers all retired, as on an organization switch, must neither renew the session nor replay (#3079).
    session-retry-renewal-for-other-user | CheckRenewedUser=FALSE | RetryKeepsActor | A renewal that installs another user's session must not count, or the expired request replays as that user.
    `,
  );
