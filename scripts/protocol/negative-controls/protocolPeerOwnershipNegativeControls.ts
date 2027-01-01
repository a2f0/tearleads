import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const PEER_OWNERSHIP_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/PeerOwnership",
    `
    peer-ownership-skipped | NoOwnership=TRUE | NoPreemption | Without the owner rule a member who read a device's peer commits its next counter before the device's own update lands (#3194).
    peer-ownership-user-scoped | UserScopedOwnership=TRUE | NoPreemption | When ownership checks only user_id instead of (user_id, device_id, key_fingerprint), a compromised sibling device of the same user can preempt another device's peer counters (#4643).
    peer-ownership-device-scoped-recovery | NoRecoverySharing=TRUE | RestoreNeverRefused | When billing-purge recovery claims pre-purge peers device-exclusively instead of as user-recovery, a stale sibling blocks fresher owner siblings from converging partially seen pre-purge peers (#4643).
    peer-ownership-refuses-reassertion | RefuseForeignSpans=TRUE | ReassertionsNeverRefused | Refusing a span within the committed frontier on another user's peer refuses an honest lagging delta or republished history that re-asserts operations it pulled (#3194).
    peer-ownership-no-rebase | NoRebase=TRUE | liveness:HonestWorkEventuallyCommitted | A device whose peer a recreation claimed is refused on every retry unless it moves its unsent operations to a fresh peer (#3194).
    peer-ownership-public-peers | PublicPeers=TRUE | HonestUpdatesAccepted | A peer named before its first commit lets a squatter claim the device's first counters, so the device's update is a re-assertion every reader voids (#3194).
    peer-ownership-no-dependency-check | NoDependencyCheck=TRUE | ReadersAgree | Without the dependency rule a member commits an update depending on a device's next counter: the device, holding that op unsent, accepts it while every other reader voids it (#3194).
    peer-ownership-undeclared-dependency | NoDeclaredJudge=TRUE | ReadersAgree | Unless readers compare an update's dependencies with those it declares, a member declares none, passes the dependency rule, and the device alone accepts its update (#3194).
    peer-ownership-no-relay | NoRelay=TRUE | NoDuplication | An owner device that forks at a frontier a stale sibling's billing-purge recreation lowered writes committed operations again on a fresh peer, and a reader holds both copies once another owner device republishes the originals (#3263, #3588).
    `,
  );
