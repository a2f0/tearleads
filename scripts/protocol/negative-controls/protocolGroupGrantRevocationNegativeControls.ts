import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const GROUP_GRANT_REVOCATION_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/GroupGrantRevocation",
    `
    group-grant-shrink-keeps-key | RotateGroupOnGrantRemoval=FALSE | RevokedGrantUnreadableByLaterMembers | A group that drops a container grant without rotating its key hands a later joiner the key its retained container wraps are sealed to (#2365 finding 20).
    group-rotation-skips-granted-container | RequireEveryRematerialization=FALSE | LiveGrantsOpenToCurrentGroupKey | A group rotation whose batch omits a granted container leaves it sealed only to group keys a joiner never receives.
    group-batch-overwrites-direct-share | RefuseStaleHead=FALSE | DirectSharesSurvive | A batch entry planned before another device's direct share replaces the head that share advanced.
    group-change-fails-on-one-race | ReplanOnStale=FALSE | FailureNeedsRepeatedRaces | Without replanning from fresh heads, one concurrent direct share leaves a group change unapplied (#2654).
    group-batch-cites-pre-batch-parent | CiteAuthoredParentHead=FALSE | FailureNeedsRepeatedRaces | A child entry citing the parent head from before the batch is refused once the parent's own entry applies, so a group granted at both levels can never change (#2651).
    `,
  );
