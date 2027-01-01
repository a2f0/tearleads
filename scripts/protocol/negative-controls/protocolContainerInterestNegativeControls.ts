import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTAINER_INTEREST_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/realtime/ContainerInterest",
    `
    ended-session-socket-survives-revalidation | CheckSessionLiveness=FALSE | EndedSessionsCloseByNextPass | Revocation publishes at most once and expiry never, so revalidation must recheck the session and close an ended session's socket (#2365 finding 27).
    unconfirmed-session-outlives-deadline | EnforceSessionDeadline=FALSE | UnconfirmedSessionsLapse | A session store that keeps failing would defer the close forever; like proofs, an unconfirmed session must lapse at its deadline (#2420).
    failed-session-read-rearms-deadline | ConfirmOnlyLiveReads=FALSE | UnconfirmedSessionsLapse | Only a live answer confirms a session; a failed or timed-out read that re-armed the deadline would extend it without limit (#2420).
    closed-socket-query-indexes-reconnect | CheckQueryOwner=FALSE | UndeclaredSocketsReceiveNoHints | A reconnected socket starts with no container interest; a query its closed predecessor left pending must not index it before its own client declares.
    principal-change-keeps-container-interest | NotifyPrincipalChanges=FALSE | OnlyReadableInterests | A group membership removal changes read access even if no container manifest changes; principal notifications must evict its subscriptions (#2266).
    unrelated-container-authorization-retry | ScopeQueryChanges=FALSE | NoUnrelatedRetries | Retrying a denied declaration on another tenant's mutation consumes its retry budget without changing access (#2266).
    unrelated-container-interest-eviction | ScopeInvalidation=FALSE | UnrelatedInterestsPreserved | Global eviction removes a different tenant's independent subscription instead of following verified ancestry (#2266).
    unauthorized-container-interest | AuthorizeInterest=FALSE | OnlyReadableInterests | Removing authorization admits a denied subscription and violates OnlyReadableInterests (#2266).
    stale-container-interest-authorization | InvalidateOnAccessChange=FALSE | OnlyReadableInterests | Removing dependency invalidation keeps a revoked subscription and violates OnlyReadableInterests (#2266).
    closed-socket-interest-authorization | CheckSocketOpen=FALSE | ClosedSocketsNeverIndexed | Removing the live-socket guard lets a late result violate ClosedSocketsNeverIndexed (#2266).
    declaration-time-path-coverage-after-move | RouteByPublishedPath=FALSE | DescendantHintRequiresCoverage | Routing descendant hints by declaration-time paths instead of published paths delivers hints after a move out (#3353).
    unverified-subtree-coverage | RequireProofForCoverage=FALSE | DescendantHintRequiresCoverage | Covering a published path without an installed proof delivers descendant hints to an unauthorized socket (#3353).
    stale-path-hint-after-move | RememberMovedContainers=FALSE | StaleHintBlockedAfterMove | Removing the hub's moved-container memory lets a pre-move hint arriving after the move reach a socket covering only the old location (#3353).
    `,
  );
