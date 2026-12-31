import type { NegativeControl } from "./protocolNegativeControlTypes";

const SYNC_HTTP_SLOT_MODEL = {
  module: "formal/tla/document-sync/SyncHttpSlotConcurrency.tla",
  config: "formal/tla/document-sync/SyncHttpSlotConcurrency.cfg",
} as const;

export const SYNC_HTTP_SLOT_NEGATIVE_CONTROLS: readonly NegativeControl[] = [
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-foreground-shares-background-slot",
    constants: { SeparateForegroundSlot: "FALSE" },
    expect: { kind: "liveness", name: "ForegroundConcurrentNoStarvation" },
    why: "One slot for all work keeps a read waiting while background demand lasts.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-exclusive-without-drain",
    constants: { DrainForExclusive: "FALSE" },
    expect: { kind: "liveness", name: "ForegroundExclusiveNoStarvation" },
    why: "Without a drain, a new background pass always takes the slot first.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-retry-does-not-renew-lease",
    constants: { RetryRenewsLease: "FALSE" },
    expect: { kind: "liveness", name: "ForegroundExclusiveNoStarvation" },
    why: "A lease that ends while its caller still waits lets background work in again.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-drain-lease-never-expires",
    constants: { ExpireLease: "FALSE" },
    expect: { kind: "liveness", name: "BackgroundResumesAfterAbandon" },
    why: "A caller that gives up cannot hold background sync back for good.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-read-model-overlaps-itself",
    constants: { ReadModelPerOrganization: "FALSE" },
    expect: { kind: "invariant", name: "PerOrgReadModelExclusivity" },
    why: "Two passes over one organization's feed would race on its cursor.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-tape-overlaps-background",
    constants: { ExclusiveExcludesBackground: "FALSE" },
    expect: { kind: "invariant", name: "NoTapeOverlapWithBackground" },
    why: "A background write between two tape steps makes the replay diverge.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-exclusive-overlaps-foreground",
    constants: { ExclusiveExcludesForeground: "FALSE" },
    expect: { kind: "invariant", name: "ExclusiveMutualExclusion" },
    why: "A concurrent read commits local rows an exclusive workflow replays.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-admits-work-while-renewing",
    constants: { HoldWorkForRenewal: "FALSE" },
    expect: { kind: "action", name: "NoNewAuthenticatedWorkWhileRenewing" },
    why: "Work sent under a refused session delays the sign-in it needs.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-cancels-only-one-waiter",
    constants: { CancelEveryWaiter: "FALSE" },
    expect: { kind: "invariant", name: "LogoutCancelsAllWaiters" },
    why: "Every caller whose request was dropped needs its own answer.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-local-work-waits-for-slot",
    constants: { LocalNeedsNoSlot: "FALSE" },
    expect: { kind: "invariant", name: "LocalWorkNeverWaits" },
    why: "Work that sends nothing has no reason to wait for other requests.",
  },
  {
    ...SYNC_HTTP_SLOT_MODEL,
    id: "http-slot-sign-out-waits-for-sync",
    constants: { SignOutPreempts: "FALSE" },
    expect: { kind: "liveness", name: "SignOutNeverStalls" },
    why: "A sign-out that waits for a free slot never comes while sync has work.",
  },
];
