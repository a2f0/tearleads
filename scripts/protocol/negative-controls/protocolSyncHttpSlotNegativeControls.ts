import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const SYNC_HTTP_SLOT_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/document-sync/SyncHttpSlotConcurrency",
    `
    http-slot-foreground-shares-background-slot | SeparateForegroundSlot=FALSE | liveness:ForegroundConcurrentNoStarvation | One slot for all work keeps a read waiting while background demand lasts.
    http-slot-exclusive-without-drain | DrainForExclusive=FALSE | liveness:ForegroundExclusiveNoStarvation | Without a drain, a new background pass always takes the slot first.
    http-slot-retry-does-not-renew-lease | RetryRenewsLease=FALSE | liveness:ForegroundExclusiveNoStarvation | A lease that ends while its caller still waits lets background work in again.
    http-slot-drain-lease-never-expires | ExpireLease=FALSE | liveness:BackgroundResumesAfterAbandon | A caller that gives up cannot hold background sync back for good.
    http-slot-read-model-overlaps-itself | ReadModelPerOrganization=FALSE | PerOrgReadModelExclusivity | Two passes over one organization's feed would race on its cursor.
    http-slot-tape-overlaps-background | ExclusiveExcludesBackground=FALSE | NoTapeOverlapWithBackground | A background write between two tape steps makes the replay diverge.
    http-slot-exclusive-overlaps-foreground | ExclusiveExcludesForeground=FALSE | ExclusiveMutualExclusion | A concurrent read commits local rows an exclusive workflow replays.
    http-slot-admits-work-while-renewing | HoldWorkForRenewal=FALSE | action:NoNewAuthenticatedWorkWhileRenewing | Work sent under a refused session delays the sign-in it needs.
    http-slot-cancels-only-one-waiter | CancelEveryWaiter=FALSE | LogoutCancelsAllWaiters | Every caller whose request was dropped needs its own answer.
    http-slot-local-work-waits-for-slot | LocalNeedsNoSlot=FALSE | LocalWorkNeverWaits | Work that sends nothing has no reason to wait for other requests.
    http-slot-sign-out-waits-for-sync | SignOutPreempts=FALSE | liveness:SignOutNeverStalls | A sign-out that waits for a free slot never comes while sync has work.
    `,
  );
