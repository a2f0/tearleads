import type { NegativeControl } from "./protocolNegativeControlTypes";

export const MEMBERSHIP_REVISION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  [
    {
      id: "membership-revision-read-before-socket-routed",
      module: "formal/tla/realtime/MembershipRevision.tla",
      config: "formal/tla/realtime/MembershipRevision.cfg",
      constants: { ReadAfterRouted: "FALSE" },
      expect: { kind: "invariant", name: "AcknowledgedClientIsCurrent" },
      why: "The acknowledgement's revision must be read after the socket is routed for its user's hints, not taken from the authorization query tabs share, or a change published before the socket opened is in neither the revision nor a hint.",
    },
    {
      id: "membership-revision-compared-with-stale-held-list",
      module: "formal/tla/realtime/MembershipRevision.tla",
      config: "formal/tla/realtime/MembershipRevision.cfg",
      constants: { CompareWhenApplied: "FALSE" },
      expect: { kind: "invariant", name: "AcknowledgedClientIsCurrent" },
      why: "The client must compare the acknowledged revision with the list it holds when it applies the answer, or a hint's read that finished first is overwritten by the older list.",
    },
  ];
