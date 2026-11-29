import { createContainerChildIndex } from "./lanes/childIndex";
import { createContainerParentHydrationQueue } from "./lanes/parentLaneQueue";
import {
  loadOrganizationSyncPausesForHydration,
  loadPausedContainerFilter,
} from "./remoteContainers/organizationSyncPauseFilter";
import {
  canHydrateRemoteContainers,
  hydrateContainerParentLanes,
} from "./remoteContainers/remoteContainerPageHydration";
import { describeRemoteContainerHydration } from "./remoteHydrationLog";
import {
  acknowledgedRootNeedsVerification,
  sessionRootChildLaneNeedsVerification,
} from "./rootFold/reconciliationTargets";
import type {
  HydrationOutcome,
  QueueContainerParentLane,
  ReconnectCrawl,
  RemoteContainerHydrationHost,
  RemoteContainerHydrationState,
} from "./types";

async function finishRemoteHydration(input: {
  changedCount: number;
  complete: boolean;
  host: RemoteContainerHydrationHost;
  isCurrent?: (() => boolean) | undefined;
  onFullyHydrated?: (() => Promise<void> | void) | undefined;
  seenContainerObservations: ReadonlyMap<string, string>;
  containerIdsBeforeHydration: ReadonlySet<string>;
  state: RemoteContainerHydrationState;
}): Promise<void> {
  if (input.isCurrent?.() === false) {
    return;
  }
  if (input.changedCount > 0) {
    input.host.updateSnapshot();
    let insertedCount = 0;
    for (const containerId of input.seenContainerObservations.keys()) {
      if (!input.containerIdsBeforeHydration.has(containerId)) {
        insertedCount++;
      }
    }
    input.state.runtime.util.log(
      describeRemoteContainerHydration({
        changedCount: input.changedCount,
        insertedCount,
      }),
    );
  }
  if (
    input.complete &&
    input.isCurrent?.() !== false &&
    input.onFullyHydrated
  ) {
    await input.onFullyHydrated();
  }
}

async function resolveForcedVerificationListings(
  state: RemoteContainerHydrationState,
  isCurrent: (() => boolean) | undefined,
): Promise<{
  readonly forceFullChildParentId: string | null;
  readonly forceFullRootListing: boolean;
} | null> {
  const organizationId = state.runtime.auth.organizationId;
  const needsRootVerification = acknowledgedRootNeedsVerification(state);
  const childVerificationRootId = sessionRootChildLaneNeedsVerification(state);
  if (
    !organizationId ||
    (!needsRootVerification && childVerificationRootId === null)
  ) {
    return { forceFullChildParentId: null, forceFullRootListing: false };
  }
  const isPaused = await loadPausedContainerFilter(state);
  if (!canHydrateRemoteContainers(state) || isCurrent?.() === false) {
    return null;
  }
  if (isPaused({ organizationId, parentId: null, systemSlot: null })) {
    return { forceFullChildParentId: null, forceFullRootListing: false };
  }
  return {
    forceFullChildParentId: childVerificationRootId,
    forceFullRootListing: needsRootVerification,
  };
}

// Distinct correlation IDs prevent an acknowledged crawl joining an older in-flight HTTP listing.
let reconnectSequence = 0;

function isParentInOrganizations(
  state: RemoteContainerHydrationState,
  parentId: string | null,
  organizationIds: ReadonlyMap<string, string>,
): boolean {
  if (parentId === null) return true;
  const orgId = state.containersById.get(parentId)?.container.organizationId;
  return orgId !== null && orgId !== undefined && organizationIds.has(orgId);
}

function shouldApplyOwedResumeResets(input: {
  readonly owedOrgIds: ReadonlyMap<string, string>;
  readonly parentIds: ReadonlyArray<string | null> | undefined;
  readonly state: RemoteContainerHydrationState;
}): boolean {
  if (input.owedOrgIds.size === 0) return false;
  if (input.parentIds === undefined || input.parentIds.includes(null)) {
    return true;
  }
  return input.parentIds.some((parentId) =>
    isParentInOrganizations(input.state, parentId, input.owedOrgIds),
  );
}

function mergeResumeResetParentIds(
  state: RemoteContainerHydrationState,
  parentIds: ReadonlyArray<string | null> | undefined,
  owedOrgIds: ReadonlyMap<string, string>,
): ReadonlyArray<string | null> | undefined {
  if (parentIds === undefined) return undefined;
  const merged = new Set<string | null>(parentIds);
  merged.add(null);
  for (const [containerId, entry] of state.containersById) {
    const orgId = entry.container.organizationId;
    if (orgId !== null && owedOrgIds.has(orgId)) {
      merged.add(containerId);
    }
  }
  return [...merged];
}

interface OwedResumeResets {
  readonly clear: () => Promise<void>;
  readonly isResumedParent: (parentId: string | null) => boolean;
  readonly mergeParentIds: (
    parentIds: ReadonlyArray<string | null> | undefined,
  ) => ReadonlyArray<string | null> | undefined;
  readonly owed: boolean;
}

const NO_OWED_RESUME_RESETS: OwedResumeResets = {
  clear: async () => undefined,
  isResumedParent: () => false,
  mergeParentIds: (parentIds) => parentIds,
  owed: false,
};

async function snapshotOwedResumeResets(
  state: RemoteContainerHydrationState,
  reconnect: ReconnectCrawl | undefined,
  parentIds: ReadonlyArray<string | null> | undefined,
  isCurrent: (() => boolean) | undefined,
): Promise<OwedResumeResets | null> {
  if (reconnect) return NO_OWED_RESUME_RESETS;
  const syncPauses = await loadOrganizationSyncPausesForHydration(state);
  if (!canHydrateRemoteContainers(state) || isCurrent?.() === false) {
    return null;
  }
  const snapshot = new Map(syncPauses.pendingResumeResets());
  const owed = shouldApplyOwedResumeResets({
    owedOrgIds: snapshot,
    parentIds,
    state,
  });
  if (!owed) return NO_OWED_RESUME_RESETS;
  return {
    clear: async () => {
      try {
        await syncPauses.clearResumeResets(
          state.runtime.infra.execSql,
          snapshot,
          { stillCurrent: isCurrent },
        );
      } catch {
        state.runtime.util.log(
          "Sync: failed to clear organization sync resume resets",
        );
      }
    },
    isResumedParent: (parentId) =>
      isParentInOrganizations(state, parentId, snapshot),
    mergeParentIds: (requested) =>
      mergeResumeResetParentIds(state, requested, snapshot),
    owed: true,
  };
}

function createDiscoveredParentLaneQueuer(input: {
  readonly containerIdsBeforeHydration: ReadonlySet<string>;
  readonly followAll: boolean;
  readonly followParent?: ((parentId: string | null) => boolean) | undefined;
  readonly queueParentLane: QueueContainerParentLane;
}): QueueContainerParentLane {
  return (containerId) => {
    if (
      input.followAll ||
      input.followParent?.(containerId) ||
      (containerId !== null &&
        !input.containerIdsBeforeHydration.has(containerId))
    ) {
      input.queueParentLane(containerId);
    }
  };
}

function recordReconnectHydrationOutcome(input: {
  readonly manualError: Error | undefined;
  readonly outcome: HydrationOutcome;
  readonly reconnect: ReconnectCrawl | undefined;
  readonly resetAllLaneWatermarks: boolean | undefined;
  readonly state: RemoteContainerHydrationState;
}): void {
  if (!input.reconnect?.isCurrent() || !canHydrateRemoteContainers(input.state))
    return;
  const manualRejection = input.resetAllLaneWatermarks
    ? input.manualError
    : undefined;
  input.reconnect.record(input.outcome, manualRejection);
  // A manual refresh sharing this crawl observes the error it would receive on its own.
  if (manualRejection) throw manualRejection;
}

export async function hydrateRemoteContainers(input: {
  followDiscoveredParentLanes?: boolean | undefined;
  host: RemoteContainerHydrationHost;
  isCurrent?: (() => boolean) | undefined;
  reconnect?: ReconnectCrawl | undefined;
  onFullyHydrated?: (() => Promise<void> | void) | undefined;
  parentIds?: ReadonlyArray<string | null> | undefined;
  resetAllLaneWatermarks?: boolean | undefined;
  resetRootLaneWatermark?: boolean | undefined;
  state: RemoteContainerHydrationState;
}): Promise<number> {
  const { host, state } = input;
  if (!canHydrateRemoteContainers(state) || input.isCurrent?.() === false) {
    return 0;
  }

  const [forcedListings, resumeResets] = await Promise.all([
    resolveForcedVerificationListings(state, input.isCurrent),
    snapshotOwedResumeResets(
      state,
      input.reconnect,
      input.parentIds,
      input.isCurrent,
    ),
  ]);
  if (!forcedListings || !resumeResets) return 0;

  const seenContainerObservations = new Map<string, string>();
  const containerIdsBeforeHydration = new Set(state.containersById.keys());
  const childIdsByParentId = createContainerChildIndex(state.containersById);
  const { lanes, queueParentLane, unmarkSkippedParentLane } =
    createContainerParentHydrationQueue({
      containerIds: state.containersById.keys(),
      forceFullChildParentId: forcedListings.forceFullChildParentId,
      forceFullRootListing: forcedListings.forceFullRootListing,
      parentIds: resumeResets.mergeParentIds(input.parentIds),
      resetAllLaneWatermarks: input.resetAllLaneWatermarks,
      resetRootLaneWatermark: input.resetRootLaneWatermark,
      ...(resumeResets.owed
        ? { shouldResetLaneWatermark: resumeResets.isResumedParent }
        : {}),
    });
  // Follow child lanes during an explicit recursive crawl or for containers first
  // discovered in this pass. The latter lets a newly authorized root populate its
  // descendants immediately, while routine ticks keep known subtrees cache-first.
  const queueDiscoveredParentLane = createDiscoveredParentLaneQueuer({
    containerIdsBeforeHydration,
    followAll: Boolean(input.followDiscoveredParentLanes),
    ...(resumeResets.owed
      ? { followParent: resumeResets.isResumedParent }
      : {}),
    queueParentLane,
  });
  let manualError: Error | undefined;
  const result = await hydrateContainerParentLanes({
    reconnect: input.reconnect && {
      laneIdPrefix: `r${++reconnectSequence}`,
      recordManualError: (error) => {
        manualError ??= error;
      },
    },
    childIdsByParentId,
    host,
    isCurrent: input.isCurrent,
    lanes,
    queueParentLane: queueDiscoveredParentLane,
    seenContainerObservations,
    state,
    unmarkSkippedParentLane,
  });
  const { changedCount } = result;
  const crawlCurrent =
    canHydrateRemoteContainers(state) && input.isCurrent?.() !== false;
  await finishRemoteHydration({
    changedCount,
    complete: result.outcome === "complete" && crawlCurrent,
    containerIdsBeforeHydration,
    host,
    isCurrent: input.isCurrent,
    onFullyHydrated: input.onFullyHydrated,
    seenContainerObservations,
    state,
  });
  // Clear once every resumed-org lane was listed without a transient retryable
  // failure; a container that failed keying verification ("refused") will not
  // heal by re-resetting every lane on future ticks.
  if (result.outcome !== "retry" && crawlCurrent && resumeResets.owed) {
    await resumeResets.clear();
  }
  recordReconnectHydrationOutcome({
    manualError,
    outcome: result.outcome,
    reconnect: input.reconnect,
    resetAllLaneWatermarks: input.resetAllLaneWatermarks,
    state,
  });
  return changedCount;
}
