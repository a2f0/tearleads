import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SYSTEM_SLOT_FOLD_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/local-trust/SystemSlotFold",
    `
    root-fold-posts-system-create-before-listing | HoldOnFold=FALSE | NoPostBeforeFoldingListing | A system-slot create re-homed onto the account root must wait for that root's listing, which folds the local copy, before it posts (#3290).
    slot-taken-create-retried-as-stale | TypedSlotConflict=FALSE | AtMostOnePost | A create refused for a taken system slot must not be retried as a stale parent (#3290).
    refused-create-reposted-in-same-pass | ParkRefused=FALSE | AtMostOnePost | A create pass reruns the intents it first listed, so a create refused for a taken slot must leave the pass, or a sibling that settles sends it again (#3290).
    system-create-hold-without-bound | HoldBound=FALSE | liveness:CreateSettles | A held create must post once its hold expires, or a device whose listings never complete waits forever (no-brick).
    system-slot-fold-skips-kept-root-copy | FoldUnderAccountRoot=FALSE | AccountTwinFoldsOnListing | A pre-auth system-container copy sitting directly under a kept account root must fold when the account's twin is listed (#3954).
    `,
  );
