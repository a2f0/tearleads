import type { NegativeControl } from "./protocolNegativeControlTypes";

const MODULE = "formal/tla/document-sync/PeerOwnership.tla";
const CONFIG = "formal/tla/document-sync/PeerOwnership.cfg";

export const PEER_OWNERSHIP_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    id: "peer-ownership-skipped",
    module: MODULE,
    config: CONFIG,
    constants: { NoOwnership: "TRUE" },
    expect: { kind: "invariant", name: "NoPreemption" },
    why: "Without the owner rule a member who read a device's peer commits its next counter before the device's own update lands (#3194).",
  },
  {
    id: "peer-ownership-user-scoped",
    module: MODULE,
    config: CONFIG,
    constants: { UserScopedOwnership: "TRUE" },
    expect: { kind: "invariant", name: "NoPreemption" },
    why: "When ownership checks only user_id instead of (user_id, device_id, key_fingerprint), a compromised sibling device of the same user can preempt another device's peer counters (#4643).",
  },
  {
    id: "peer-ownership-device-scoped-recovery",
    module: MODULE,
    config: CONFIG,
    constants: { NoRecoverySharing: "TRUE" },
    expect: { kind: "invariant", name: "RestoreNeverRefused" },
    why: "When billing-purge recovery claims pre-purge peers device-exclusively instead of as user-recovery, a stale sibling blocks fresher owner siblings from converging partially seen pre-purge peers (#4643).",
  },
  {
    id: "peer-ownership-refuses-reassertion",
    module: MODULE,
    config: CONFIG,
    constants: { RefuseForeignSpans: "TRUE" },
    expect: { kind: "invariant", name: "ReassertionsNeverRefused" },
    why: "Refusing a span within the committed frontier on another user's peer refuses an honest lagging delta or republished history that re-asserts operations it pulled (#3194).",
  },
  {
    id: "peer-ownership-no-rebase",
    module: MODULE,
    config: CONFIG,
    constants: { NoRebase: "TRUE" },
    expect: { kind: "liveness", name: "HonestWorkEventuallyCommitted" },
    why: "A device whose peer a recreation claimed is refused on every retry unless it moves its unsent operations to a fresh peer (#3194).",
  },
  {
    id: "peer-ownership-public-peers",
    module: MODULE,
    config: CONFIG,
    constants: { PublicPeers: "TRUE" },
    expect: { kind: "invariant", name: "HonestUpdatesAccepted" },
    why: "A peer named before its first commit lets a squatter claim the device's first counters, so the device's update is a re-assertion every reader voids (#3194).",
  },
  {
    id: "peer-ownership-no-dependency-check",
    module: MODULE,
    config: CONFIG,
    constants: { NoDependencyCheck: "TRUE" },
    expect: { kind: "invariant", name: "ReadersAgree" },
    why: "Without the dependency rule a member commits an update depending on a device's next counter: the device, holding that op unsent, accepts it while every other reader voids it (#3194).",
  },
  {
    id: "peer-ownership-undeclared-dependency",
    module: MODULE,
    config: CONFIG,
    constants: { NoDeclaredJudge: "TRUE" },
    expect: { kind: "invariant", name: "ReadersAgree" },
    why: "Unless readers compare an update's dependencies with those it declares, a member declares none, passes the dependency rule, and the device alone accepts its update (#3194).",
  },
  {
    id: "peer-ownership-no-relay",
    module: MODULE,
    config: CONFIG,
    constants: { NoRelay: "TRUE" },
    expect: { kind: "invariant", name: "NoDuplication" },
    why: "An owner device that forks at a frontier a stale sibling's billing-purge recreation lowered writes committed operations again on a fresh peer, and a reader holds both copies once another owner device republishes the originals (#3263, #3588).",
  },
];
