import {
  ContainerSyncWatermarkRepository,
  containerParentSyncLane,
} from "../../../../data/persistence/container-contents/containerSyncWatermarkPersistence";
import type {
  HydrationOutcome,
  ReconnectCrawl,
  RemoteContainerHydrationState,
} from "../types";
import { loadOrganizationSyncPausesForHydration } from "./organizationSyncPauseFilter";
import { canHydrateRemoteContainers } from "./remoteContainerPageHydration";

/**
 * The root lane (`null`) lists root containers across every organization, so
 * it must reset alongside a resumed organization's own parent lanes to pick up
 * roots created while that organization was paused.
 */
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

export type OwedResumeResets =
  | { readonly status: "none" }
  | {
      readonly status: "owed";
      readonly clearEligible: (isStillCurrent: () => boolean) => Promise<void>;
      readonly isResumedParent: (parentId: string | null) => boolean;
      readonly mergeParentIds: (
        parentIds: ReadonlyArray<string | null> | undefined,
      ) => ReadonlyArray<string | null> | undefined;
      readonly recordLaneOutcome: (
        parentId: string | null,
        outcome: HydrationOutcome,
      ) => void;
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

function collectRefusedParentLanes(input: {
  readonly clearableOrgIds: Iterable<string>;
  readonly refusedParentsByOrgId: ReadonlyMap<string, ReadonlySet<string>>;
  readonly rootRefused: boolean;
}): Array<string | null> {
  const lanes: Array<string | null> = [];
  if (input.rootRefused) lanes.push(null);
  for (const orgId of input.clearableOrgIds) {
    for (const parentId of input.refusedParentsByOrgId.get(orgId) ?? []) {
      lanes.push(parentId);
    }
  }
  return lanes;
}

async function rewindRefusedParentWatermarks(input: {
  readonly execSql: RemoteContainerHydrationState["runtime"]["infra"]["execSql"];
  readonly isStillCurrent: () => boolean;
  readonly refusedParents: ReadonlyArray<string | null>;
}): Promise<boolean> {
  if (input.refusedParents.length === 0) return true;
  const rewound = await new ContainerSyncWatermarkRepository(
    input.execSql,
  ).clearWatermarks(
    input.refusedParents.map((parentId) => containerParentSyncLane(parentId)),
    { stillCurrent: input.isStillCurrent },
  );
  return rewound && input.isStillCurrent();
}

export async function snapshotOwedResumeResets(
  state: RemoteContainerHydrationState,
  reconnect: ReconnectCrawl | undefined,
  parentIds: ReadonlyArray<string | null> | undefined,
  isCurrent: (() => boolean) | undefined,
): Promise<OwedResumeResets | null> {
  if (reconnect) return { status: "none" };
  const syncPauses = await loadOrganizationSyncPausesForHydration(state);
  if (!canHydrateRemoteContainers(state) || isCurrent?.() === false) {
    return null;
  }
  const snapshot = new Map(syncPauses.pendingResumeResets());
  if (
    !shouldApplyOwedResumeResets({ owedOrgIds: snapshot, parentIds, state })
  ) {
    return { status: "none" };
  }
  let rootRetry = false;
  let rootRefused = false;
  const retryOrgIds = new Set<string>();
  const refusedParentsByOrgId = new Map<string, Set<string>>();
  return {
    clearEligible: async (isStillCurrent) => {
      if (rootRetry || !isStillCurrent()) return;
      const clearable = clearableResumeResets(snapshot, retryOrgIds);
      if (clearable.size === 0) return;
      const refusedParents = collectRefusedParentLanes({
        clearableOrgIds: clearable.keys(),
        refusedParentsByOrgId,
        rootRefused,
      });
      try {
        // Rewind any refused lane's persisted cursor behind the gap before
        // clearing the resume marker, so a watermark that kept advancing during
        // the pause cannot permanently hide the refused container once it heals.
        const rewound = await rewindRefusedParentWatermarks({
          execSql: state.runtime.infra.execSql,
          isStillCurrent,
          refusedParents,
        });
        if (!rewound) return;
        await syncPauses.clearResumeResets(
          state.runtime.infra.execSql,
          clearable,
          { stillCurrent: isStillCurrent },
        );
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        state.runtime.util.log(
          `Sync: failed to clear organization sync resume resets: ${detail}`,
        );
      }
    },
    isResumedParent: (parentId) =>
      isParentInOrganizations(state, parentId, snapshot),
    mergeParentIds: (requested) =>
      mergeResumeResetParentIds(state, requested, snapshot),
    recordLaneOutcome: (parentId, outcome) => {
      if (outcome === "complete") return;
      if (parentId === null) {
        if (outcome === "retry") rootRetry = true;
        else rootRefused = true;
        return;
      }
      const orgId =
        state.containersById.get(parentId)?.container.organizationId;
      if (!orgId || !snapshot.has(orgId)) return;
      if (outcome === "retry") {
        retryOrgIds.add(orgId);
        return;
      }
      const refused = refusedParentsByOrgId.get(orgId) ?? new Set<string>();
      refused.add(parentId);
      refusedParentsByOrgId.set(orgId, refused);
    },
    status: "owed",
  };
}
