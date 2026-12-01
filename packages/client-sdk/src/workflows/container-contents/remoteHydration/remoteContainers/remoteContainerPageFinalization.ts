import type { QueuedParentLaneFetch } from "../lanes/laneFetchMarkers";
import {
  hasUnusableContinuation,
  queueNextPage,
} from "../lanes/parentLanePaging";
import type {
  ContainerParentHydrationLane,
  FetchedContainerParentLanePage,
  HydrationOutcome,
  ReconnectPages,
  RemoteContainerHydrationState,
} from "../types";
import {
  markRootMembershipSweepFailed,
  type RootLaneMembershipSweep,
  recordRootMembershipPage,
} from "./rootLaneMembershipSweep";

export interface HydrationProgress {
  changedCount: number;
  outcome: HydrationOutcome;
  shouldStop: boolean;
}

function checkpointPage(
  fetchedPage: FetchedContainerParentLanePage,
  reconnect: ReconnectPages | undefined,
  pendingLaneFetches: QueuedParentLaneFetch[],
): boolean {
  const { lane, response, syncLane } = fetchedPage;
  // Only a drained chain can advance a reconnect checkpoint. Otherwise a
  // cycle can alternate the durable cursor between successive attempts.
  if (reconnect && response.hasMore) return true;
  const nextWatermark =
    response.nextWatermark ??
    (lane.continuationCursors ? (lane.watermark ?? null) : null);
  if (response.hasMore && !nextWatermark) return false;
  pendingLaneFetches.push({
    response: { hasMore: response.hasMore, nextWatermark },
    syncLane,
  });
  return true;
}

export function finalizeContainerParentLanePage(input: {
  readonly changedCount: number;
  readonly continueRefusedParent?:
    | ((parentId: string | null) => boolean)
    | undefined;
  readonly fetchedPage: FetchedContainerParentLanePage;
  readonly isCurrent?: (() => boolean) | undefined;
  readonly outcome: HydrationOutcome;
  readonly pendingLaneFetches: QueuedParentLaneFetch[];
  readonly queueContinuationLane: (lane: ContainerParentHydrationLane) => void;
  readonly reconnect?: ReconnectPages | undefined;
  readonly rootMembership: RootLaneMembershipSweep;
  readonly state: RemoteContainerHydrationState;
}): HydrationProgress {
  const { changedCount, fetchedPage, outcome } = input;
  const { lane, response } = fetchedPage;
  // A bad continuation invalidates the cursor, independently verified rows still apply.
  if (hasUnusableContinuation(fetchedPage)) {
    markRootMembershipSweepFailed(input.rootMembership, lane);
    return { changedCount, outcome: "retry", shouldStop: false };
  }
  // A refused item leaves a gap in this lane. Later pages can still discover
  // independent children, but none may move its durable cursor past the gap.
  const continueAfterRefusal =
    outcome === "refused" &&
    (input.continueRefusedParent?.(lane.parentId) ?? false);
  if (outcome !== "complete" && !input.reconnect && !continueAfterRefusal) {
    markRootMembershipSweepFailed(input.rootMembership, lane);
    return { changedCount, outcome, shouldStop: false };
  }
  if (outcome !== "complete") {
    markRootMembershipSweepFailed(input.rootMembership, lane);
  }
  const skipWatermarkWrite = lane.skipWatermarkWrite || outcome !== "complete";
  if (
    !skipWatermarkWrite &&
    !checkpointPage(fetchedPage, input.reconnect, input.pendingLaneFetches)
  ) {
    return { changedCount, outcome: "retry", shouldStop: true };
  }
  const sweepId = recordRootMembershipPage({
    hasMore: response.hasMore,
    itemIds: response.items.map((item) => item.id),
    lane,
    outcome,
    sweep: input.rootMembership,
  });
  const nextPage =
    sweepId !== null && lane.rootMembershipSweepId === undefined
      ? { ...fetchedPage, lane: { ...lane, rootMembershipSweepId: sweepId } }
      : fetchedPage;

  queueNextPage(nextPage, skipWatermarkWrite, input.queueContinuationLane);
  return { changedCount, outcome, shouldStop: false };
}
