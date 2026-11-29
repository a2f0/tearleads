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

const ORG_METADATA_SLOT = `sys_v1_${"m".repeat(43)}`;

async function makeRoot(
  id: string,
  organizationId: string,
): Promise<ContainerState> {
  return {
    container: {
      effectiveAccessLevel: "admin",
      icon: null,
      id,
      metadataDocumentId: `${id}-meta`,
      name: `Root ${id}`,
      organizationId,
      parentId: null,
      serverCreatedAt: "2026-09-01T00:00:00.000Z",
      serverUpdatedAt: "2026-09-01T00:00:00.000Z",
      systemSlot: ORG_METADATA_SLOT,
    },
    doc: await createContainerMetadataDocument(id),
    record: {
      accessEpoch: 1,
      accessStateHash: `${id}-hash`,
      contentKeyBundle: null,
      documentId: `${id}-meta`,
      documentKekTargets: null,
      documentManifestBundle: null,
      id,
      lastCommitLsn: null,
      metadataUpdates: "",
      snapshotEndVersion: "",
    },
  };
}

function makeSubfolder(input: {
  id: string;
  organizationId: string;
  parentId: string;
}): RemoteContainer {
  return {
    createdAt: "2026-09-12T05:00:00.000Z",
    effectiveAccessLevel: "admin",
    id: input.id,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: `${input.id}-hash`,
    metadataDocumentId: `${input.id}-meta`,
    metadataReferencedPrincipals: [],
    metadataUpdateCount: 0,
    organizationId: input.organizationId,
    parentId: input.parentId,
    systemSlot: null,
    updatedAt: "2026-09-12T05:00:00.000Z",
  };
}

test("a refused page with hasMore=true still drains later paused-period pages and only clears once later pages succeed", async () => {
  const pausedOrgId = "org-paused-multipage";
  const pausedRootId = "paused-root-multipage";
  const page1Good = makeSubfolder({
    id: "page1-good",
    organizationId: pausedOrgId,
    parentId: pausedRootId,
  });
  const page1Refused = makeSubfolder({
    id: "page1-refused",
    organizationId: pausedOrgId,
    parentId: pausedRootId,
  });
  const page2Paused = makeSubfolder({
    id: "page2-created-during-pause",
    organizationId: pausedOrgId,
    parentId: pausedRootId,
  });
  const page1Watermark: SyncWatermark = {
    id: "v2:pub:10:00000000-0000-4000-8000-000000000010",
    updatedAt: "2026-09-12T04:00:00.000Z",
  };
  const page2Watermark: SyncWatermark = {
    id: "v2:pub:20:00000000-0000-4000-8000-000000000020",
    updatedAt: "2026-09-12T05:00:00.000Z",
  };

  await withTestExecSql("paused-org-refused-multipage", async (execSql) => {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    const pausedRoot = await makeRoot(pausedRootId, pausedOrgId);
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      pausedRoot.container,
      pausedRoot.record,
    );
    // Simulate a watermark that kept moving past page 2 while paused.
    const watermarks = new ContainerSyncWatermarkRepository(execSql);
    await watermarks.saveWatermark(
      containerParentSyncLane(pausedRootId),
      page2Watermark,
    );

    const scope = createDomainScope();
    const pauses = getOrCreateOrganizationSyncPauses(scope);
    await pauses.replace(execSql, [pausedOrgId]);
    await pauses.replace(execSql, []);

    let failPage2 = true;
    const runtime = cachedContainerHydrationRuntime(
      [page1Good, page2Paused],
      execSql,
    );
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
          if (containerId === page1Refused.id) {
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
          results: request.lanes.map((lane) => {
            if (lane.parentId !== pausedRootId) {
              return {
                laneId: lane.laneId,
                page: {
                  hasMore: false,
                  items: [],
                  nextWatermark: null,
                  tombstones: [],
                },
              };
            }
            if (!lane.watermark) {
              return {
                laneId: lane.laneId,
                page: {
                  hasMore: true,
                  items: [
                    { ...page1Good, depth: 1 },
                    { ...page1Refused, depth: 1 },
                  ],
                  nextWatermark: page1Watermark,
                  tombstones: [],
                },
              };
            }
            if (failPage2) {
              return {
                failure: {
                  code: "internal_error",
                  message: "Transient page 2 error",
                  status: 503,
                },
                laneId: lane.laneId,
              };
            }
            return {
              laneId: lane.laneId,
              page: {
                hasMore: false,
                items: [{ ...page2Paused, depth: 1 }],
                nextWatermark: page2Watermark,
                tombstones: [],
              },
            };
          }),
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

    // Pass 1: page 1 has a refused item and continues to page 2, which hits 503.
    // The resume-reset marker MUST remain set so page 2 is not lost.
    await hydrateRemoteContainers({ host, state });
    expect(state.containersById.has(page1Good.id)).toBe(true);
    expect(state.containersById.has(page2Paused.id)).toBe(false);
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, scope)).has(
        pausedOrgId,
      ),
    ).toBe(true);

    // Pass 2: page 2 succeeds; paused-period container on page 2 is recovered,
    // the refused lane's persisted watermark is rewound behind the page-1 gap,
    // and the resume-reset marker clears cleanly.
    failPage2 = false;
    await hydrateRemoteContainers({ host, state });
    expect(state.containersById.has(page2Paused.id)).toBe(true);
    expect(state.containersById.has(page1Refused.id)).toBe(false);
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, scope)).size,
    ).toBe(0);
    expect(
      await watermarks.loadWatermark(containerParentSyncLane(pausedRootId)),
    ).toBeNull();

    // Pass 3: once page1Refused heals on the server, a normal routine crawl
    // starts from the rewound null cursor (not the pause-era watermark) and
    // recovers page1Refused and advances the watermark cleanly.
    const healedRuntime = cachedContainerHydrationRuntime(
      [page1Good, page1Refused, page2Paused],
      execSql,
    );
    Object.assign(healedRuntime.auth, runtime.auth);
    Object.assign(healedRuntime.state, runtime.state);
    Object.assign(healedRuntime, {
      apiClient: {
        ...healedRuntime.apiClient,
        listContainerParentLanes: async (
          request: ListContainerParentLanesRequest,
        ) => ({
          results: request.lanes.map((lane) => ({
            laneId: lane.laneId,
            page: {
              hasMore: false,
              items:
                lane.parentId === pausedRootId && !lane.watermark
                  ? [
                      { ...page1Good, depth: 1 },
                      { ...page1Refused, depth: 1 },
                      { ...page2Paused, depth: 1 },
                    ]
                  : [],
              nextWatermark:
                lane.parentId === pausedRootId ? page2Watermark : null,
              tombstones: [],
            },
          })),
        }),
      },
    });
    const healedState = {
      ...state,
      runtime: healedRuntime,
    } as unknown as RemoteContainerHydrationState;
    await hydrateRemoteContainers({ host, state: healedState });
    expect(healedState.containersById.has(page1Refused.id)).toBe(true);
    expect(
      await watermarks.loadWatermark(containerParentSyncLane(pausedRootId)),
    ).toEqual(page2Watermark);
  });
});

test("a transient failure in an unrelated org lane does not prevent clearing a resumed org's marker", async () => {
  const resumedOrgId = "org-resumed-clean";
  const flakyOrgId = "org-unrelated-flaky";
  const resumedRootId = "resumed-root-clean";
  const flakyRootId = "flaky-root-other";
  const missed = makeSubfolder({
    id: "resumed-org-subfolder",
    organizationId: resumedOrgId,
    parentId: resumedRootId,
  });

  await withTestExecSql("paused-org-unrelated-flaky", async (execSql) => {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    const resumedRoot = await makeRoot(resumedRootId, resumedOrgId);
    const flakyRoot = await makeRoot(flakyRootId, flakyOrgId);
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      resumedRoot.container,
      resumedRoot.record,
    );
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      flakyRoot.container,
      flakyRoot.record,
    );

    const scope = createDomainScope();
    const pauses = getOrCreateOrganizationSyncPauses(scope);
    await pauses.replace(execSql, [resumedOrgId]);
    await pauses.replace(execSql, []);

    const runtime = cachedContainerHydrationRuntime([missed], execSql);
    Object.assign(runtime.auth, {
      isAuthenticated: true,
      organizationId: flakyOrgId,
      userId: "user-1",
    });
    Object.assign(runtime.state, { domainScope: scope, online: true });
    Object.assign(runtime, {
      apiClient: {
        ...runtime.apiClient,
        listContainerParentLanes: async (
          request: ListContainerParentLanesRequest,
        ) => ({
          results: request.lanes.map((lane) => {
            if (lane.parentId === flakyRootId) {
              return {
                failure: {
                  code: "internal_error",
                  message: "Unrelated org lane transient error",
                  status: 503,
                },
                laneId: lane.laneId,
              };
            }
            return {
              laneId: lane.laneId,
              page: {
                hasMore: false,
                items:
                  lane.parentId === resumedRootId
                    ? [{ ...missed, depth: 1 }]
                    : [],
                nextWatermark: null,
                tombstones: [],
              },
            };
          }),
        }),
      },
    });
    const state = {
      containerListingFailures: 0,
      containerParentIdsNeedingHydration: new Set<string | null>(),
      containersById: new Map<string, ContainerState>([
        [resumedRootId, resumedRoot],
        [flakyRootId, flakyRoot],
      ]),
      persistence: sqlContainerContentsPersistence,
      rootLaneHydrated: true,
      runtime,
    } as unknown as RemoteContainerHydrationState;
    const host = {
      persistContainerState: async () => ({
        record: resumedRoot.record,
        status: "persisted" as const,
      }),
      updateSnapshot: () => {},
    };

    await hydrateRemoteContainers({ host, state });
    expect(state.containersById.has(missed.id)).toBe(true);
    expect(
      (await loadPendingOrganizationSyncResumeResets(execSql, scope)).size,
    ).toBe(0);
  });
});
