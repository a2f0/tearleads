import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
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
  loadPendingOrganizationSyncResumeResets,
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

async function makeRootContainer(input: {
  id: string;
  organizationId: string;
  systemSlot?: string | null;
}): Promise<ContainerState> {
  return {
    container: {
      effectiveAccessLevel: "admin",
      icon: null,
      id: input.id,
      metadataDocumentId: `${input.id}-meta`,
      name: `Root ${input.id}`,
      organizationId: input.organizationId,
      parentId: null,
      serverCreatedAt: "2026-09-01T00:00:00.000Z",
      serverUpdatedAt: "2026-09-01T00:00:00.000Z",
      systemSlot: input.systemSlot ?? ORG_METADATA_SLOT,
    },
    doc: await createContainerMetadataDocument(input.id),
    record: {
      accessEpoch: 1,
      accessStateHash: `${input.id}-hash`,
      contentKeyBundle: null,
      documentId: `${input.id}-meta`,
      documentKekTargets: null,
      documentManifestBundle: null,
      id: input.id,
      lastCommitLsn: null,
      metadataUpdates: "",
      snapshotEndVersion: "",
    },
  };
}

test("paused org keeps lane freshness markers, durably owes a scoped resume reset across restarts, and clears it on completion", async () => {
  const pausedOrgId = "org-paused-2";
  const otherOrgId = "org-unrelated-1";
  const pausedRootId = "paused-root-2";
  const otherRootId = "other-root-1";
  const missedSubfolderId = "subfolder-created-during-pause";
  const watermarkAfterSubfolder: SyncWatermark = {
    id: "v2:pub:20:00000000-0000-4000-8000-000000000020",
    updatedAt: "2026-09-12T05:00:00.000Z",
  };
  const otherWatermark: SyncWatermark = {
    id: "v2:pub:10:00000000-0000-4000-8000-000000000010",
    updatedAt: "2026-09-10T05:00:00.000Z",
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
    const pausedRoot = await makeRootContainer({
      id: pausedRootId,
      organizationId: pausedOrgId,
    });
    const otherRoot = await makeRootContainer({
      id: otherRootId,
      organizationId: otherOrgId,
    });
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      pausedRoot.container,
      pausedRoot.record,
    );
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      otherRoot.container,
      otherRoot.record,
    );

    const buildHydrationFixture = (
      domainScope = createDomainScope(),
      options: {
        failListings?: boolean;
        onLaneRequest?: (
          parentId: string | null,
          watermark: SyncWatermark | null,
        ) => void;
      } = {},
    ) => {
      const runtime = cachedContainerHydrationRuntime(
        [missedSubfolder],
        execSql,
      );
      Object.assign(runtime.auth, {
        isAuthenticated: true,
        organizationId: otherOrgId,
        userId: "user-1",
      });
      Object.assign(runtime.state, { domainScope, online: true });
      Object.assign(runtime, {
        apiClient: {
          ...runtime.apiClient,
          listContainerParentLanes: async (
            request: ListContainerParentLanesRequest,
          ) => {
            if (options.failListings) return null;
            return {
              results: request.lanes.map((lane) => {
                options.onLaneRequest?.(lane.parentId, lane.watermark ?? null);
                if (lane.parentId === pausedRootId) {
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
                if (lane.parentId === otherRootId) {
                  return {
                    laneId: lane.laneId,
                    page: {
                      hasMore: false,
                      items: [],
                      nextWatermark: otherWatermark,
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
          [otherRootId, otherRoot],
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

    // 1. While paused, routine crawl skips the subfolder yet keeps lane
    //    freshness markers and marks the root lane hydrated.
    const scope1 = createDomainScope();
    const pauses1 = getOrCreateOrganizationSyncPauses(scope1);
    await pauses1.replace(execSql, [pausedOrgId]);
    const pausedFixture = buildHydrationFixture(scope1);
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
    expect(
      await watermarks.loadWatermark(containerParentSyncLane(otherRootId)),
    ).toEqual(otherWatermark);

    // 2. Resume hits transient 503 while online; durable marker persists.
    const failedResumeFixture = buildHydrationFixture(scope1, {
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
    expect([
      ...(await loadPendingOrganizationSyncResumeResets(execSql, scope1)),
    ]).toEqual([pausedOrgId]);

    // 3. A targeted crawl for an unrelated org does NOT get upgraded or clear
    //    the resumed org's marker.
    const unrelatedRequests: Array<
      readonly [string | null, SyncWatermark | null]
    > = [];
    const unrelatedFixture = buildHydrationFixture(scope1, {
      onLaneRequest: (parentId, watermark) =>
        unrelatedRequests.push([parentId, watermark]),
    });
    await hydrateRemoteContainers({
      host: unrelatedFixture.host,
      parentIds: [otherRootId],
      state: unrelatedFixture.state,
    });
    expect(unrelatedRequests).toEqual([[otherRootId, otherWatermark]]);
    expect([
      ...(await loadPendingOrganizationSyncResumeResets(execSql, scope1)),
    ]).toEqual([pausedOrgId]);

    // 4. Simulate app restart (fresh DomainScope): startup schedules ONLY root
    //    and the resumed org's lanes (not unrelated fresh org lanes), and a
    //    routine crawl resets only the resumed org's watermark (keeping the
    //    unrelated org's watermark intact) and clears the marker on completion.
    const observedAfterRestart: Array<
      readonly [string | null, SyncWatermark | null]
    > = [];
    const restartedScope = createDomainScope();
    const restartedFixture = buildHydrationFixture(restartedScope, {
      onLaneRequest: (parentId, watermark) =>
        observedAfterRestart.push([parentId, watermark]),
    });
    await inspectStartupHydration({ state: restartedFixture.state });
    expect(
      restartedFixture.state.containerParentIdsNeedingHydration.has(null),
    ).toBe(true);
    expect(
      restartedFixture.state.containerParentIdsNeedingHydration.has(
        pausedRootId,
      ),
    ).toBe(true);
    expect(
      restartedFixture.state.containerParentIdsNeedingHydration.has(
        otherRootId,
      ),
    ).toBe(false);

    await hydrateRemoteContainers({
      host: restartedFixture.host,
      state: restartedFixture.state,
    });
    expect(observedAfterRestart).toContainEqual([pausedRootId, null]);
    expect(observedAfterRestart).toContainEqual([otherRootId, otherWatermark]);
    expect(restartedFixture.state.containersById.has(missedSubfolderId)).toBe(
      true,
    );
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, restartedScope))
        .size,
    ).toBe(0);

    // 5. Subsequent routine crawl uses the saved watermark normally.
    observedAfterRestart.length = 0;
    await hydrateRemoteContainers({
      host: restartedFixture.host,
      state: restartedFixture.state,
    });
    expect(observedAfterRestart).toContainEqual([
      pausedRootId,
      watermarkAfterSubfolder,
    ]);
  });
});

test("a refused container during resume catch-up still clears the resume-reset marker so later ticks do not loop", async () => {
  const pausedOrgId = "org-paused-refused";
  const pausedRootId = "paused-root-refused";
  const goodSubfolderId = "good-subfolder";
  const refusedSubfolderId = "refused-subfolder";
  const goodSubfolder: RemoteContainer = {
    createdAt: "2026-09-12T05:00:00.000Z",
    effectiveAccessLevel: "admin",
    id: goodSubfolderId,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: "good-hash",
    metadataDocumentId: "good-meta",
    metadataReferencedPrincipals: [],
    metadataUpdateCount: 0,
    organizationId: pausedOrgId,
    parentId: pausedRootId,
    systemSlot: null,
    updatedAt: "2026-09-12T05:00:00.000Z",
  };
  const refusedSubfolder: RemoteContainer = {
    ...goodSubfolder,
    id: refusedSubfolderId,
    metadataAccessStateHash: "tampered-hash",
    metadataDocumentId: "refused-meta",
  };

  await withTestExecSql("paused-org-resume-refused", async (execSql) => {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    const pausedRoot = await makeRootContainer({
      id: pausedRootId,
      organizationId: pausedOrgId,
    });
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      pausedRoot.container,
      pausedRoot.record,
    );

    const scope = createDomainScope();
    const pauses = getOrCreateOrganizationSyncPauses(scope);
    await pauses.replace(execSql, [pausedOrgId]);
    await pauses.replace(execSql, []);
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, scope)).has(
        pausedOrgId,
      ),
    ).toBe(true);

    // Only goodSubfolder has a verified projection in the fixture; refusedSubfolder
    // triggers a keying verification refusal ("refused" outcome).
    const runtime = cachedContainerHydrationRuntime([goodSubfolder], execSql);
    Object.assign(runtime.auth, {
      isAuthenticated: true,
      organizationId: "personal-org",
      userId: "user-1",
    });
    Object.assign(runtime.state, { domainScope: scope, online: true });
    const originalGetProjection =
      runtime.apiClient.getContainerWriterProjection;
    Object.assign(runtime, {
      apiClient: {
        ...runtime.apiClient,
        getContainerWriterProjection: async (containerId: string) => {
          if (containerId === refusedSubfolderId) {
            throw new KeyingVerificationError(
              "signature_mismatch",
              "Tampered container manifest",
            );
          }
          return originalGetProjection(containerId);
        },
        listContainerParentLanes: async (
          request: ListContainerParentLanesRequest,
        ) => ({
          results: request.lanes.map((lane) => ({
            laneId: lane.laneId,
            page: {
              hasMore: false,
              items:
                lane.parentId === pausedRootId
                  ? [
                      { ...goodSubfolder, depth: 1 },
                      { ...refusedSubfolder, depth: 1 },
                    ]
                  : [],
              nextWatermark: null,
              tombstones: [],
            },
          })),
        }),
      },
    });
    const state = {
      containerListingFailures: 0,
      containerParentIdsNeedingHydration: new Set<string | null>(),
      containersById: new Map<string, ContainerState>([
        [pausedRootId, pausedRoot],
      ]),
      persistence: sqlContainerContentsPersistence,
      rootLaneHydrated: true,
      runtime,
    } as unknown as RemoteContainerHydrationState;
    const host = {
      persistContainerState: async () => ({
        record: pausedRoot.record,
        status: "persisted" as const,
      }),
      updateSnapshot: () => {},
    };

    await hydrateRemoteContainers({ host, state });
    expect(state.containersById.has(goodSubfolderId)).toBe(true);
    expect(state.containersById.has(refusedSubfolderId)).toBe(false);
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, scope)).size,
    ).toBe(0);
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

    await pauses.replace(execSql, ["org-cas"]);
    expect(pauses.pendingResumeResets().size).toBe(0);
    await pauses.replace(execSql, []);
    const secondSnapshot = new Map(pauses.pendingResumeResets());
    expect(secondSnapshot.get("org-cas")).not.toBe(
      firstSnapshot.get("org-cas"),
    );

    await pauses.clearResumeResets(execSql, firstSnapshot);
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, scope)).has(
        "org-cas",
      ),
    ).toBe(true);
    expect(pauses.pendingResumeResets().get("org-cas")).toBe(
      secondSnapshot.get("org-cas"),
    );

    await pauses.clearResumeResets(execSql, secondSnapshot);
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, scope)).size,
    ).toBe(0);
  });
});
