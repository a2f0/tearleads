import type {
  HydrationOutcome,
  ReconnectCrawl,
  RemoteContainerHydrationState,
} from "../types";
import { loadOrganizationSyncPausesForHydration } from "./organizationSyncPauseFilter";
import { canHydrateRemoteContainers } from "./remoteContainerPageHydration";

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

export interface OwedResumeResets {
  readonly clearEligible: (isStillCurrent: () => boolean) => Promise<void>;
  readonly isResumedParent: (parentId: string | null) => boolean;
  readonly mergeParentIds: (
    parentIds: ReadonlyArray<string | null> | undefined,
  ) => ReadonlyArray<string | null> | undefined;
  readonly owed: boolean;
  readonly recordLaneOutcome: (
    parentId: string | null,
    outcome: HydrationOutcome,
  ) => void;
}

const NO_OWED_RESUME_RESETS: OwedResumeResets = {
  clearEligible: async () => undefined,
  isResumedParent: () => false,
  mergeParentIds: (parentIds) => parentIds,
  owed: false,
  recordLaneOutcome: () => undefined,
};

function clearableResumeResets(
  snapshot: ReadonlyMap<string, string>,
  retryOrgIds: ReadonlySet<string>,
): Map<string, string> {
  const clearable = new Map<string, string>();
  for (const [orgId, nonce] of snapshot) {
    if (!retryOrgIds.has(orgId)) clearable.set(orgId, nonce);
  }
  return clearable;
}

export async function snapshotOwedResumeResets(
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
  if (
    !shouldApplyOwedResumeResets({ owedOrgIds: snapshot, parentIds, state })
  ) {
    return NO_OWED_RESUME_RESETS;
  }
  let rootRetry = false;
  const retryOrgIds = new Set<string>();
  return {
    clearEligible: async (isStillCurrent) => {
      if (rootRetry || !isStillCurrent()) return;
      const clearable = clearableResumeResets(snapshot, retryOrgIds);
      if (clearable.size === 0) return;
      try {
        await syncPauses.clearResumeResets(
          state.runtime.infra.execSql,
          clearable,
          { stillCurrent: isStillCurrent },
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
    recordLaneOutcome: (parentId, outcome) => {
      if (outcome !== "retry") return;
      if (parentId === null) {
        rootRetry = true;
        return;
      }
      const orgId =
        state.containersById.get(parentId)?.container.organizationId;
      if (orgId && snapshot.has(orgId)) retryOrgIds.add(orgId);
    },
  };
}
