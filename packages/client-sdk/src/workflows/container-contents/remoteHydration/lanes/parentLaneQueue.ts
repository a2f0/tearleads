import type {
  ContainerParentHydrationLane,
  QueueContainerParentLane,
} from "../types";

function followUpUnwatermarkedLane(
  parentId: string | null,
  input: {
    readonly forceFullChildParentId?: string | null | undefined;
    readonly forceFullRootListing?: boolean | undefined;
    readonly resetRootLaneWatermark?: boolean | undefined;
  },
): ContainerParentHydrationLane | null {
  if (parentId !== null && parentId === input.forceFullChildParentId) {
    // Unwatermarked full child listing guarantees unchanged system children
    // under the session root still run verifyRemoteContainerDestination.
    return {
      membershipOnly: true,
      parentId,
      skipWatermarkWrite: true,
      watermark: null,
    };
  }
  if (parentId === null && input.forceFullRootListing) {
    // Unwatermarked full root listing guarantees an unchanged acknowledged
    // root still runs verifyRemoteContainerDestination (e.g. after upgrade
    // or before cold-start stale-root / pre-login reconciliation).
    return {
      membershipOnly: true,
      parentId,
      rootMembershipSweepId: 1,
      skipWatermarkWrite: true,
      watermark: null,
    };
  }
  if (parentId === null && input.resetRootLaneWatermark) {
    return {
      idsOnly: true,
      membershipOnly: true,
      parentId,
      rootMembershipSweepId: 1,
      skipWatermarkWrite: true,
      watermark: null,
    };
  }
  return null;
}

export function createContainerParentHydrationQueue(input: {
  containerIds: Iterable<string>;
  forceFullChildParentId?: string | null | undefined;
  forceFullRootListing?: boolean | undefined;
  parentIds?: Iterable<string | null> | undefined;
  resetAllLaneWatermarks?: boolean | undefined;
  resetRootLaneWatermark?: boolean | undefined;
  shouldResetLaneWatermark?: ((parentId: string | null) => boolean) | undefined;
}): {
  lanes: ContainerParentHydrationLane[];
  queueParentLane: QueueContainerParentLane;
  unmarkSkippedParentLane: (parentId: string | null) => void;
} {
  const queuedParentIds = new Set<string>();
  const lanes: ContainerParentHydrationLane[] = [];
  const laneKeyFor = (parentId: string | null) =>
    parentId === null ? "root" : `container:${parentId}`;
  const unmarkSkippedParentLane = (parentId: string | null) => {
    queuedParentIds.delete(laneKeyFor(parentId));
  };
  const queueParentLane = (parentId: string | null) => {
    const laneKey = laneKeyFor(parentId);
    if (queuedParentIds.has(laneKey)) {
      return;
    }

    queuedParentIds.add(laneKey);
    // A restoration or resume-reset crawl resets its scoped lanes: a newly
    // re-granted or resumed descendant may sit behind a persisted watermark.
    if (
      input.resetAllLaneWatermarks ||
      input.shouldResetLaneWatermark?.(parentId)
    ) {
      lanes.push({
        parentId,
        ...(parentId === null ? { rootMembershipSweepId: 1 } : {}),
        watermark: null,
      });
      return;
    }
    lanes.push({ parentId });
    const followUp = followUpUnwatermarkedLane(parentId, input);
    if (followUp) lanes.push(followUp);
  };

  if (input.parentIds) {
    for (const parentId of input.parentIds) {
      queueParentLane(parentId);
    }
  } else {
    queueParentLane(null);
    for (const containerId of input.containerIds) {
      queueParentLane(containerId);
    }
  }

  return { lanes, queueParentLane, unmarkSkippedParentLane };
}
