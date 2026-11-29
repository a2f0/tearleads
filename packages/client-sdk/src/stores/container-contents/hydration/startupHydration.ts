import {
  type ContainerContentsPersistence,
  ContainerSyncWatermarkRepository,
  createContainerParentSyncLane,
  type ExecSql,
} from "../../../workflows/container-contents/containerPersistence";
import { hasStartupDocumentSyncWork } from "../../../workflows/container-contents/documentPriming";
import {
  acknowledgedRootNeedsVerification,
  loadPendingOrganizationSyncResumeResets,
  sessionRootChildLaneNeedsVerification,
} from "../../../workflows/container-contents/remoteHydration";
import { isDatabaseUnavailableError } from "../../../workflows/container-contents/syncLane";
import type { DomainScope } from "../../../workflows/sync/coordination";

const STARTUP_REMOTE_HYDRATION_FRESH_MS = 15 * 60_000;

interface StartupHydrationState {
  containerParentIdsNeedingHydration: Set<string | null>;
  containersById: ReadonlyMap<
    string,
    {
      container: {
        metadataDocumentId?: string | null | undefined;
        organizationId?: string | null | undefined;
        parentId: string | null;
        systemSlot?: string | null | undefined;
      };
    }
  >;
  rootLaneHydrated: boolean;
  runtime: {
    auth: {
      defaultOrganizationId?: string | null | undefined;
      isAuthenticated: boolean;
      organizationId?: string | null;
      rootContainerId?: string | null | undefined;
      userId?: string | null | undefined;
    };
    infra: { execSql: ExecSql };
    state: {
      containerId: string | null;
      domainScope?: DomainScope | undefined;
      online: boolean;
    };
  };
}

function isFreshStartupRemoteHydrationCheck(
  checkedAt: string,
  nowMs: number,
): boolean {
  const checkedAtMs = Date.parse(checkedAt);
  return (
    Number.isFinite(checkedAtMs) &&
    nowMs - checkedAtMs <= STARTUP_REMOTE_HYDRATION_FRESH_MS
  );
}

function shouldHydrateUnmarkedStartupRoot(
  state: StartupHydrationState,
): boolean {
  // An empty authenticated cache needs one root probe to discover the remote
  // tree. Existing local-only roots are deliberately left cache-first; explicit
  // refresh and remote events can reconcile them without polling every startup.
  return state.containersById.size === 0;
}

async function getStaleStartupRemoteHydrationParentIds(
  state: StartupHydrationState,
  isCurrent?: (() => boolean) | undefined,
): Promise<Array<string | null> | null> {
  const parentIds = [null, ...state.containersById.keys()];
  const syncLanes = parentIds.map((parentId) =>
    createContainerParentSyncLane(parentId),
  );
  const domainScope = state.runtime.state.domainScope;
  const [checkRecords, pendingResumeResetOrgIds] = await Promise.all([
    new ContainerSyncWatermarkRepository(
      state.runtime.infra.execSql,
    ).loadCheckRecords(syncLanes),
    domainScope
      ? loadPendingOrganizationSyncResumeResets(
          state.runtime.infra.execSql,
          domainScope,
        ).catch((error: unknown) => {
          if (isCurrent?.() !== false) {
            reportStartupHydrationError(
              "Failed to load pending organization sync resume resets:",
              error,
            );
          }
          return new Set<string>();
        })
      : Promise.resolve(new Set<string>()),
  ]);
  if (isCurrent?.() === false) {
    return null;
  }
  const nowMs = Date.now();
  const rootCheckRecord = checkRecords[0];
  const needsRootVerification = acknowledgedRootNeedsVerification(state);
  const childVerificationRootId = sessionRootChildLaneNeedsVerification(state);
  state.rootLaneHydrated =
    !needsRootVerification &&
    Boolean(
      rootCheckRecord &&
        isFreshStartupRemoteHydrationCheck(rootCheckRecord.checkedAt, nowMs),
    );
  const hydrateUnmarkedRoot = shouldHydrateUnmarkedStartupRoot(state);
  const hasPendingResumeResets = pendingResumeResetOrgIds.size > 0;

  return parentIds.filter((parentId, index) => {
    if (index === 0 && (needsRootVerification || hasPendingResumeResets)) {
      return true;
    }
    if (
      parentId !== null &&
      hasPendingResumeResets &&
      pendingResumeResetOrgIds.has(
        state.containersById.get(parentId)?.container.organizationId ?? "",
      )
    ) {
      return true;
    }
    if (
      childVerificationRootId !== null &&
      parentId === childVerificationRootId
    ) {
      return true;
    }
    const checkRecord = checkRecords[index];
    if (!checkRecord) {
      return hydrateUnmarkedRoot && index === 0;
    }

    return !isFreshStartupRemoteHydrationCheck(checkRecord.checkedAt, nowMs);
  });
}

function reportStartupHydrationError(message: string, error: unknown) {
  if (isDatabaseUnavailableError(error)) {
    return;
  }

  console.error(message, error);
}

export async function inspectStartupHydration(input: {
  isCurrent?: (() => boolean) | undefined;
  state: StartupHydrationState;
}): Promise<boolean> {
  const { state } = input;
  if (!state.runtime.auth.isAuthenticated || !state.runtime.state.online) {
    return false;
  }

  let parentIds: Array<string | null> | null;
  try {
    parentIds = await getStaleStartupRemoteHydrationParentIds(
      state,
      input.isCurrent,
    );
  } catch (error: unknown) {
    if (input.isCurrent?.() === false) {
      return false;
    }
    reportStartupHydrationError(
      "Failed to inspect startup container contents hydration:",
      error,
    );
    return false;
  }
  if (!parentIds || input.isCurrent?.() === false) {
    return false;
  }
  const activeContainerId = state.runtime.state.containerId;
  const shouldScheduleStaleRootRecovery =
    state.rootLaneHydrated &&
    activeContainerId !== null &&
    !state.containersById.has(activeContainerId);
  if (parentIds.length === 0) {
    return shouldScheduleStaleRootRecovery;
  }

  for (const parentId of parentIds) {
    state.containerParentIdsNeedingHydration.add(parentId);
  }
  return shouldScheduleStaleRootRecovery;
}

export async function hasStartupContainerSyncWork(state: {
  containersById: ReadonlyMap<string, unknown>;
  persistence: ContainerContentsPersistence;
  runtime: { infra: { execSql: ExecSql } };
}): Promise<boolean> {
  const execSql = state.runtime.infra.execSql;
  const [createIntents, moveIntents] = await Promise.all([
    state.persistence.listPendingCreateIntents(execSql),
    state.persistence.listUnsyncedMoveIntents(execSql),
  ]);
  if (createIntents.length > 0 || moveIntents.length > 0) {
    return true;
  }

  // Durable document-level work (pending creates, queued Loro updates or
  // attachments, pending document move intents) is drained by lane passes too:
  // the pass primes the owning document stores, which register and request
  // their own sync lanes. Without this probe, a relaunch whose only pending
  // work is document-level never schedules any lane and the write queue sits
  // unattempted forever.
  if (await hasStartupDocumentSyncWork(execSql)) {
    return true;
  }

  const containerIds = Array.from(state.containersById.keys());
  if (containerIds.length === 0) {
    return false;
  }
  const [
    containersWithPendingMetadata,
    containersWithPullContinuations,
    owedMetadataReads,
  ] = await Promise.all([
    state.persistence.listContainerIdsWithPendingUpdates(execSql, containerIds),
    state.persistence.listContainerIdsWithPullContinuations(
      execSql,
      containerIds,
    ),
    // A read a listing owed before the restart needs a pass even when the
    // cached tree is fresh and no connection is acknowledged.
    state.persistence.listContainerMetadataRevalidations(execSql),
  ]);
  return (
    containersWithPendingMetadata.length > 0 ||
    containersWithPullContinuations.length > 0 ||
    owedMetadataReads.length > 0
  );
}
