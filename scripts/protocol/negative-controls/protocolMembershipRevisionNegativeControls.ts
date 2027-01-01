import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const MEMBERSHIP_REVISION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/realtime/MembershipRevision",
    `
    membership-revision-read-before-socket-routed | ReadAfterRouted=FALSE | AcknowledgedClientIsCurrent | The acknowledgement's revision must be read after the socket is routed for its user's hints, not taken from the authorization query tabs share, or a change published before the socket opened is in neither the revision nor a hint.
    membership-revision-compared-with-stale-held-list | CompareWhenApplied=FALSE | AcknowledgedClientIsCurrent | The client must compare the acknowledged revision with the list it holds when it applies the answer, or a hint's read that finished first is overwritten by the older list.
    `,
  );
