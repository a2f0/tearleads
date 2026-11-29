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
import { createDomainScope } from "../../../data/shared/domainScope";
import {
  getOrCreateOrganizationSyncPauses,
  hasPendingOrganizationSyncResumeResets,
} from "../../../data/sync/organizationSyncPauses";
import { createContainerMetadataDocument } from "../../../workflows/container-contents/metadata/containerMetadataDocument";
import { hydrateRemoteContainers } from "../../../workflows/container-contents/remoteHydration/hydrateRemoteContainers";
import type {
  ContainerState,
  RemoteContainer,
  RemoteContainerHydrationState,
} from "../../../workflows/container-contents/remoteHydration/types";
import { setOrganizationSyncPaused } from "../../../workflows/organizations/memberships/organizationMemberships";
import { inspectStartupHydration } from "./startupHydration";

const ORG_METADATA_SLOT = `sys_v1_${"m".repeat(43)}`;

test("paused org keeps lane freshness markers, durably owes a resume reset across failed crawls and restarts, and clears it on completion", async () => {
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

  await withTestExecSql("paused-org-resume-reset", async (execSql) => {
    await sqlContainerContentsPersistence.ensureSchema(execSql);

    const buildHydrationFixture = async (
      domainScope = createDomainScope(),
      options: {
        failListings?: boolean;
        onPausedRootRequest?: (watermark: SyncWatermark | null) => void;
      } = {},
    ) => {
      const runtime = cachedContainerHydrationRuntime(
        [missedSubfolder],
        execSql,
      );
      Object.assign(runtime.auth, {
        isAuthenticated: true,
        organizationId: "personal-org-1",
        userId: "user-1",
      });
      Object.assign(runtime.state, { domainScope, online: true });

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
          systemSlot: ORG_METADATA_SLOT,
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

      Object.assign(runtime, {
        apiClient: {
          ...runtime.apiClient,
          listContainerParentLanes: async (
            request: ListContainerParentLanesRequest,
          ) => {
            if (options.failListings) return null;
            return {
              results: request.lanes.map((lane) => {
                if (lane.parentId === pausedRootId) {
                  options.onPausedRootRequest?.(lane.watermark ?? null);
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

      const state = {
        containerListingFailures: 0,
        containerParentIdsNeedingHydration: new Set<string | null>(),
        containersById: new Map<string, ContainerState>([
          [pausedRootId, pausedRoot],
        ]),
        persistence: sqlContainerContentsPersistence,
        rootLaneHydrated: false,
        runtime,
      } as unknown as RemoteContainerHydrationState & {
        containerParentIdsNeedingHydration: Set<string | null>;
        rootLaneHydrated: boolean;
      };
      const host = {
        persistContainerState: async () => ({
          record: pausedRoot.record,
          status: "persisted" as const,
        }),
        updateSnapshot: () => {},
      };
      return { host, runtime, state };
    };

    // 1. While org is paused, routine crawl skips the subfolder yet still
    //    records lane freshness checks and marks the root lane hydrated.
    const scope1 = createDomainScope();
    const pauses1 = getOrCreateOrganizationSyncPauses(scope1);
    await pauses1.replace(execSql, [pausedOrgId]);
    const pausedFixture = await buildHydrationFixture(scope1);
    await hydrateRemoteContainers({
      host: pausedFixture.host,
      state: pausedFixture.state,
    });
    expect(pausedFixture.state.containersById.has(missedSubfolderId)).toBe(
      false,
    );
    expect(pausedFixture.state.rootLaneHydrated).toBe(true);
    const watermarks = new ContainerSyncWatermarkRepository(execSql);
    expect(
      await watermarks.loadWatermark(containerParentSyncLane(pausedRootId)),
    ).toEqual(watermarkAfterSubfolder);
    const checkRecords = await watermarks.loadCheckRecords([
      containerParentSyncLane(null),
      containerParentSyncLane(pausedRootId),
    ]);
    expect(checkRecords[0]).not.toBeNull();
    expect(checkRecords[1]).not.toBeNull();

    // 2. Resume hits a transient 503 while online; durable resume-reset marker
    //    stays recorded in SQLite.
    const failedResumeFixture = await buildHydrationFixture(scope1, {
      failListings: true,
    });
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
      domainScope: scope1,
      execSql,
      host: {
        resumeSync: async () => {
          await hydrateRemoteContainers({
            followDiscoveredParentLanes: true,
            host: failedResumeFixture.host,
            resetAllLaneWatermarks: true,
            state: failedResumeFixture.state,
          });
        },
      },
      isCurrent: () => true,
      organizationId: pausedOrgId,
      paused: false,
    });
    expect(resumeResult.status).toBe("updated");
    expect(await hasPendingOrganizationSyncResumeResets(execSql)).toBe(true);

    // 3. Simulate app restart (fresh DomainScope): startup hydration still
    //    schedules hydration despite fresh check markers, and a plain routine
    //    crawl automatically upgrades to reset watermarks and discovers the
    //    missed subfolder.
    const observedAfterRestart: Array<SyncWatermark | null> = [];
    const restartedScope = createDomainScope();
    const restartedFixture = await buildHydrationFixture(restartedScope, {
      onPausedRootRequest: (watermark) => observedAfterRestart.push(watermark),
    });
    await inspectStartupHydration({ state: restartedFixture.state });
    expect(
      restartedFixture.state.containerParentIdsNeedingHydration.has(
        pausedRootId,
      ),
    ).toBe(true);

    await hydrateRemoteContainers({
      host: restartedFixture.host,
      state: restartedFixture.state,
    });
    expect(observedAfterRestart).toEqual([null]);
    expect(restartedFixture.state.containersById.has(missedSubfolderId)).toBe(
      true,
    );
    expect(await hasPendingOrganizationSyncResumeResets(execSql)).toBe(false);

    // 4. Subsequent routine crawl uses the saved watermark normally.
    observedAfterRestart.length = 0;
    await hydrateRemoteContainers({
      host: restartedFixture.host,
      state: restartedFixture.state,
    });
    expect(observedAfterRestart).toEqual([watermarkAfterSubfolder]);
  });
});

test("re-pausing and re-resuming during an in-flight resume crawl preserves the newer resume reset", async () => {
  await withTestExecSql("paused-org-resume-cas", async (execSql) => {
    const scope = createDomainScope();
    const pauses = getOrCreateOrganizationSyncPauses(scope);
    await pauses.replace(execSql, ["org-cas"]);
    await pauses.replace(execSql, []);
    const firstSnapshot = new Map(pauses.pendingResumeResets());
    expect(firstSnapshot.size).toBe(1);

    // Pause and resume again while the first crawl is in flight.
    await pauses.replace(execSql, ["org-cas"]);
    expect(pauses.pendingResumeResets().size).toBe(0);
    await pauses.replace(execSql, []);
    const secondSnapshot = new Map(pauses.pendingResumeResets());
    expect(secondSnapshot.get("org-cas")).not.toBe(
      firstSnapshot.get("org-cas"),
    );

    // Clearing the stale snapshot must not erase the newer resume's marker.
    await pauses.clearResumeResets(execSql, firstSnapshot);
    expect(await hasPendingOrganizationSyncResumeResets(execSql)).toBe(true);
    expect(pauses.pendingResumeResets().get("org-cas")).toBe(
      secondSnapshot.get("org-cas"),
    );

    await pauses.clearResumeResets(execSql, secondSnapshot);
    expect(await hasPendingOrganizationSyncResumeResets(execSql)).toBe(false);
  });
});
