import { expect, test } from "bun:test";
import type { ListContainerParentLanesRequest } from "@tearleads/validators/request";
import type { SyncWatermark } from "@tearleads/validators/response";
import { withTestExecSql } from "../../../../test/helpers/data/withTestExecSql";
import { cachedContainerHydrationRuntime } from "../../../../test/helpers/workflows/cachedContainerHydrationRuntime";
import { sqlContainerContentsPersistence } from "../../../data/persistence/container-contents/containerContentsPersistence";
import {
  ContainerSyncWatermarkRepository,
  containerParentSyncLane,
} from "../../../data/persistence/container-contents/containerSyncWatermarkPersistence";
import { getOrCreateOrganizationSyncPauses } from "../../../data/sync/organizationSyncPauses";
import { createContainerMetadataDocument } from "../../../workflows/container-contents/metadata/containerMetadataDocument";
import { hydrateRemoteContainers } from "../../../workflows/container-contents/remoteHydration/hydrateRemoteContainers";
import type {
  ContainerState,
  RemoteContainer,
  RemoteContainerHydrationState,
} from "../../../workflows/container-contents/remoteHydration/types";
import { setOrganizationSyncPaused } from "../../../workflows/organizations/memberships/organizationMemberships";
import {
  requestContainerContentsRemoteHydration,
  resumeContainerContentsRecoveryHydration,
} from "./remoteHydrationRequest";
import type { RemoteHydrationRequestState } from "./remoteHydrationRequestTypes";

test("paused org parent lane preserves watermark across skipped subfolders and retains interrupted resume crawls", async () => {
  const pausedOrgId = "org-paused-2";
  const pausedRootId = "paused-root-2";
  const missedSubfolderId = "subfolder-created-during-pause";
  const watermarkAfterSubfolder: SyncWatermark = {
    id: "v2:pub:20:00000000-0000-4000-8000-000000000020",
    updatedAt: "2026-09-12T05:00:00.000Z",
  };
  const missedSubfolder: RemoteContainer = {
    createdAt: "2026-09-12T05:00:00.000Z",
    effectiveAccessLevel: "admin",
    id: missedSubfolderId,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "subfolder-hash",
    metadataDocumentId: "subfolder-meta",
    metadataReferencedPrincipals: [],
    metadataUpdateCount: 0,
    organizationId: pausedOrgId,
    parentId: pausedRootId,
    systemSlot: null,
    updatedAt: "2026-09-12T05:00:00.000Z",
  };

  await withTestExecSql("paused-org-resume-watermark", async (execSql) => {
    await sqlContainerContentsPersistence.ensureSchema(execSql);

    const runtime = cachedContainerHydrationRuntime([missedSubfolder], execSql);
    Object.assign(runtime.auth, {
      isAuthenticated: true,
      organizationId: "personal-org-1",
      userId: "user-1",
    });
    Object.assign(runtime.state, { online: true });
    const domainScope = runtime.state.domainScope;
    const pauses = getOrCreateOrganizationSyncPauses(domainScope);
    await pauses.replace(execSql, [pausedOrgId]);

    const pausedRoot: ContainerState = {
      container: {
        effectiveAccessLevel: "admin",
        icon: null,
        id: pausedRootId,
        metadataDocumentId: "paused-root-meta",
        name: "Paused Org Root",
        organizationId: pausedOrgId,
        parentId: null,
        serverCreatedAt: "2026-09-01T00:00:00.000Z",
        serverUpdatedAt: "2026-09-01T00:00:00.000Z",
        systemSlot: null,
      },
      doc: await createContainerMetadataDocument(pausedRootId),
      record: {
        accessEpoch: 1,
        accessStateHash: "paused-root-hash",
        contentKeyBundle: null,
        documentId: "paused-root-meta",
        documentKekTargets: null,
        documentManifestBundle: null,
        id: pausedRootId,
        lastCommitLsn: null,
        metadataUpdates: "",
        snapshotEndVersion: "",
      },
    };
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      pausedRoot.container,
      pausedRoot.record,
    );

    let simulateTransient503 = false;
    const observedWatermarksForPausedRoot: Array<SyncWatermark | null> = [];
    Object.assign(runtime, {
      apiClient: {
        ...runtime.apiClient,
        listContainerParentLanes: async (
          request: ListContainerParentLanesRequest,
        ) => {
          if (simulateTransient503) return null;
          return {
            results: request.lanes.map((lane) => {
              if (lane.parentId === pausedRootId) {
                observedWatermarksForPausedRoot.push(lane.watermark ?? null);
                const alreadyPast =
                  lane.watermark?.id === watermarkAfterSubfolder.id;
                return {
                  laneId: lane.laneId,
                  page: {
                    hasMore: false,
                    items: alreadyPast
                      ? []
                      : [{ ...missedSubfolder, depth: 1 }],
                    nextWatermark: watermarkAfterSubfolder,
                    tombstones: [],
                  },
                };
              }
              if (lane.idsOnly) {
                return {
                  idsPage: {
                    hasMore: false,
                    items: [
                      {
                        effectiveAccessLevel: "admin" as const,
                        id: pausedRootId,
                        organizationId: pausedOrgId,
                        parentId: null,
                        systemSlot: null,
                      },
                    ],
                    nextWatermark: null,
                  },
                  laneId: lane.laneId,
                };
              }
              return {
                laneId: lane.laneId,
                page: {
                  hasMore: false,
                  items: [],
                  nextWatermark: null,
                  tombstones: [],
                },
              };
            }),
          };
        },
      },
    });

    const hydrationState = {
      containerListingFailures: 0,
      containerParentIdsNeedingHydration: new Set<string | null>(),
      containersById: new Map<string, ContainerState>([
        [pausedRootId, pausedRoot],
      ]),
      initializePromise: null,
      lifecycleGeneration: 1,
      localContainersNeedRefresh: false,
      persistence: sqlContainerContentsPersistence,
      remoteHydrationGeneration: null,
      remoteHydrationPromise: null,
      remoteHydrationStructuralGeneration: null,
      rootLaneHydrated: true,
      snapshot: { ready: true },
      structuralGeneration: 1,
      runtime,
    } as unknown as RemoteContainerHydrationState & RemoteHydrationRequestState;

    // 1. Routine crawl while org is paused must NOT advance pausedRoot's watermark.
    await hydrateRemoteContainers({
      host: {
        persistContainerState: async () => ({
          record: pausedRoot.record,
          status: "persisted" as const,
        }),
        updateSnapshot: () => {},
      },
      state: hydrationState,
    });
    expect(hydrationState.containersById.has(missedSubfolderId)).toBe(false);
    const savedWatermark = await new ContainerSyncWatermarkRepository(
      execSql,
    ).loadWatermark(containerParentSyncLane(pausedRootId));
    expect(savedWatermark).toBeNull();

    // 2. Resume hits transient 503 while online -> recovery hydration is retained.
    simulateTransient503 = true;
    const resumeResult = await setOrganizationSyncPaused({
      apiClient: {
        listOrganizationMemberships: async () => ({ memberships: [] }),
        updateOrganizationMembership: async () => ({
          data: {
            isPersonalOrganizationOwner: false,
            leaveRequestedAt: null,
            organizationId: pausedOrgId,
            syncPaused: false,
          },
          ok: true as const,
        }),
      },
      domainScope,
      execSql,
      host: {
        resumeSync: async () => {
          await requestContainerContentsRemoteHydration({
            followDiscoveredParentLanes: true,
            host: {
              persistContainerState: async () => ({
                record: pausedRoot.record,
                status: "persisted" as const,
              }),
              updateSnapshot: () => {},
            },
            resetAllLaneWatermarks: true,
            resetRootLaneWatermark: true,
            resumeRecoveryWork: async () => {},
            scheduleSync: () => {},
            state: hydrationState,
          });
        },
      },
      isCurrent: () => true,
      organizationId: pausedOrgId,
      paused: false,
    });
    expect(resumeResult.status).toBe("updated");
    expect(pauses.pausedOrganizationIds().has(pausedOrgId)).toBe(false);

    // Server recovers; retained recovery hydration runs and discovers missed subfolder.
    simulateTransient503 = false;
    observedWatermarksForPausedRoot.length = 0;
    const retained = resumeContainerContentsRecoveryHydration(hydrationState);
    expect(retained).not.toBeNull();
    await retained;

    expect(observedWatermarksForPausedRoot).toEqual([null]);
    expect(hydrationState.containersById.has(missedSubfolderId)).toBe(true);
    expect(
      await new ContainerSyncWatermarkRepository(execSql).loadWatermark(
        containerParentSyncLane(pausedRootId),
      ),
    ).toEqual(watermarkAfterSubfolder);
  });
});
