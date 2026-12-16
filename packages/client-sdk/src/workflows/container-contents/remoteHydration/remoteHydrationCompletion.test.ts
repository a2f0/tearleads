import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  DecodedContainerWriterProjectionBatchItem,
  ListContainerParentLanesResponse,
  ListContainersResponse,
} from "@tearleads/validators/response";
import { createSignedContainerDirectory } from "../../../../test/helpers/data/signedContainerDirectory";
import { containerContentsOrganizationHost } from "../../../../test/helpers/workflows/containerContentsOrganizationHost";
import { withPrincipalPolicies } from "../../../../test/helpers/workflows/principalPolicyServiceFixture";
import { createDomainScope } from "../../../data/shared/domainScope";
import { getOrCreateOrganizationSyncPauses } from "../../../data/sync/organizationSyncPauses";
import {
  ContainerSyncWatermarkRepository,
  createContainerParentSyncLane,
  defaultContainerContentsPersistence,
} from "../containerPersistence";
import { hydrateRemoteContainers } from "./index";
import type { ContainerState, RemoteContainerHydrationState } from "./types";

const emptyLanePage = (): ListContainersResponse => ({
  hasMore: false,
  items: [],
  nextWatermark: null,
  tombstones: [],
});

test("restoration cleanup callback runs only after a complete hydration", async () => {
  const { close, execSql } = await createTestExecSql(
    "tombstone-restoration-completeness",
  );
  try {
    let failNextRequest = true;
    const state = {
      containersById: new Map<string, ContainerState>(),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        apiClient: {
          async listContainerParentLanes(request: {
            lanes: ReadonlyArray<{ laneId: string }>;
          }): Promise<ListContainerParentLanesResponse | null> {
            if (failNextRequest) {
              failNextRequest = false;
              return null;
            }
            return {
              results: request.lanes.map(({ laneId }) => ({
                laneId,
                page: emptyLanePage(),
              })),
            };
          },
        },
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;
    const host = {
      persistContainerState: async () => {
        throw new Error("empty hydration must not persist a container");
      },
      updateSnapshot: () => {},
    };
    let completedHydrations = 0;
    const hydrate = () =>
      hydrateRemoteContainers({
        followDiscoveredParentLanes: true,
        host,
        onFullyHydrated: () => {
          completedHydrations += 1;
        },
        state,
      });

    await hydrate();
    expect(completedHydrations).toBe(0);
    await hydrate();
    expect(completedHydrations).toBe(1);
  } finally {
    await close();
  }
});

const timestamp = "2026-01-01T00:00:00.000Z";

function containerItem(
  id: string,
  parentId: string | null,
  depth: number,
  hasChildContainers: boolean,
): ListContainersResponse["items"][number] {
  return {
    createdAt: timestamp,
    depth,
    effectiveAccessLevel: "write",
    hasChildContainers,
    id,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: `access-${id}`,
    metadataDocumentId: `metadata-${id}`,
    metadataReferencedPrincipals: [],
    metadataUpdateCount: 1,
    organizationId: "organization-1",
    parentId,
    systemSlot: null,
    updatedAt: timestamp,
  };
}

test("hydrateRemoteContainers pipelines multi-item child batches, batches cross-lane projections, and marks empty leaves without crawling them", async () => {
  const { close, execSql } = await createTestExecSql("pipelined-crawl");
  const root = containerItem("root-1", null, 0, true);
  const branchA = containerItem("branch-a", root.id, 1, true);
  const branchB = containerItem("branch-b", root.id, 1, true);
  const emptyLeafD1 = containerItem("leaf-d1", root.id, 1, false);
  const leafA = containerItem("leaf-a", branchA.id, 2, false);
  const leafB = containerItem("leaf-b", branchB.id, 2, false);
  const all = [root, branchA, branchB, emptyLeafD1, leafA, leafB];

  const directory = await createSignedContainerDirectory(
    all.map(({ id, metadataDocumentId, organizationId, parentId }) => ({
      id,
      metadataDocumentId,
      organizationId,
      parentId,
    })),
  );

  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const parentLaneBatches: Array<ReadonlyArray<string | null>> = [];
    const projectionQueryBatches: string[][] = [];
    const batchAppliedSizes: number[] = [];
    const state = {
      containersById: new Map<string, ContainerState>(),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: directory.resolveTrustedUserIdentity,
        apiClient: {
          getContainerWriterProjection: directory.getContainerWriterProjection,
          getCurrentPrincipalPolicy: async () => null,
          listContainerParentLanes: async (request: {
            lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
          }): Promise<ListContainerParentLanesResponse> => {
            parentLaneBatches.push(request.lanes.map((lane) => lane.parentId));
            return {
              results: request.lanes.map(({ laneId, parentId }) => ({
                laneId,
                page: {
                  hasMore: false,
                  items:
                    parentId === null
                      ? [root]
                      : parentId === root.id
                        ? [branchA, branchB, emptyLeafD1]
                        : parentId === branchA.id
                          ? [leafA]
                          : parentId === branchB.id
                            ? [leafB]
                            : [],
                  nextWatermark: {
                    id: `wm-${parentId ?? "root"}`,
                    updatedAt: timestamp,
                  },
                  tombstones: [],
                },
              })),
            };
          },
          queryContainerWriterProjections: async (
            targets: ReadonlyArray<{ readonly id: string }>,
          ) => {
            projectionQueryBatches.push(targets.map((target) => target.id));
            const out = new Map<
              string,
              DecodedContainerWriterProjectionBatchItem
            >();
            for (const target of targets) {
              const projection = await directory.getContainerWriterProjection(
                target.id,
              );
              if (projection) {
                out.set(target.id, { containerId: target.id, projection });
              }
            }
            return out;
          },
        },
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;

    const changed = await hydrateRemoteContainers({
      followDiscoveredParentLanes: true,
      host: {
        persistContainerState: async () => ({ status: "missing" }),
        updateSnapshot: () => {},
      },
      onBatchApplied: () => {
        batchAppliedSizes.push(state.containersById.size);
      },
      state,
    });

    expect(changed).toBe(6);
    expect(parentLaneBatches).toEqual([
      [null],
      [root.id],
      [branchA.id, branchB.id],
    ]);
    expect(batchAppliedSizes).toEqual([4]);
    expect(projectionQueryBatches).toEqual([
      [root.id],
      [branchA.id, branchB.id, emptyLeafD1.id],
      [leafA.id, leafB.id],
    ]);

    const watermarks = new ContainerSyncWatermarkRepository(execSql);
    const listedBranchChecks = await watermarks.loadCheckRecords([
      createContainerParentSyncLane(branchA.id),
      createContainerParentSyncLane(branchB.id),
    ]);
    expect(listedBranchChecks.every((check) => check !== null)).toBe(true);

    const skippedLeafLanes = [emptyLeafD1, leafA, leafB].map((leaf) =>
      createContainerParentSyncLane(leaf.id),
    );
    const skippedChecks = await watermarks.loadCheckRecords(skippedLeafLanes);
    expect(skippedChecks).toEqual([null, null, null]);
  } finally {
    await close();
  }
});

test("empty-leaf skip still crawls newly discovered leaves under resetAllLaneWatermarks, reconnect, resumed org resets, or existing local children", async () => {
  const { close, execSql } = await createTestExecSql("empty-leaf-negatives");
  const root = containerItem("neg-root", null, 0, true);
  const leaf = containerItem("neg-leaf", root.id, 1, false);
  const localChild = containerItem("neg-local-child", leaf.id, 2, false);
  const directory = await createSignedContainerDirectory(
    [root, leaf, localChild].map(
      ({ id, metadataDocumentId, organizationId, parentId }) => ({
        id,
        metadataDocumentId,
        organizationId,
        parentId,
      }),
    ),
  );

  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const runScenario = async (options: {
      hasLocalChild?: boolean;
      reconnect?: boolean;
      resetAllLaneWatermarks?: boolean;
      resumedOrganization?: boolean;
    }): Promise<Array<string | null>> => {
      const seenParents: Array<string | null> = [];
      const domainScope = createDomainScope();
      if (options.resumedOrganization) {
        const pauses = getOrCreateOrganizationSyncPauses(domainScope);
        await pauses.replace(execSql, [root.organizationId]);
        await pauses.replace(execSql, []);
      }
      const containersById = new Map<string, ContainerState>();
      if (options.hasLocalChild) {
        containersById.set(localChild.id, {
          container: { ...localChild, name: "Local child" },
          doc: {},
          record: {
            accessEpoch: 1,
            accessStateHash: localChild.metadataAccessStateHash,
            documentId: localChild.metadataDocumentId,
            id: localChild.id,
            metadataUpdates: "",
            snapshotEndVersion: "",
          },
        } as unknown as ContainerState);
      }
      const state = {
        containersById,
        persistence: defaultContainerContentsPersistence,
        runtime: withPrincipalPolicies({
          organizations: containerContentsOrganizationHost,
          resolveTrustedUserIdentity: directory.resolveTrustedUserIdentity,
          apiClient: {
            getContainerWriterProjection:
              directory.getContainerWriterProjection,
            getCurrentPrincipalPolicy: async () => null,
            listContainerParentLanes: async (request: {
              lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
            }): Promise<ListContainerParentLanesResponse> => {
              for (const lane of request.lanes) {
                seenParents.push(lane.parentId);
              }
              return {
                results: request.lanes.map(({ laneId, parentId }) => ({
                  laneId,
                  page: {
                    hasMore: false,
                    items:
                      parentId === null
                        ? [root]
                        : parentId === root.id
                          ? [leaf]
                          : [],
                    nextWatermark: null,
                    tombstones: [],
                  },
                })),
              };
            },
          },
          auth: { isAuthenticated: true, organizationId: root.organizationId },
          infra: { dbStatus: "ready", execSql },
          state: { domainScope, online: true },
          util: { log: () => {} },
        }),
      } as unknown as RemoteContainerHydrationState;

      await hydrateRemoteContainers({
        followDiscoveredParentLanes: true,
        host: {
          persistContainerState: async () => ({ status: "missing" }),
          updateSnapshot: () => {},
        },
        ...(options.reconnect
          ? {
              reconnect: {
                isCurrent: () => true,
                record: () => {},
              },
            }
          : {}),
        resetAllLaneWatermarks: options.resetAllLaneWatermarks,
        state,
      });
      return seenParents;
    };

    expect(await runScenario({ resetAllLaneWatermarks: true })).toContain(
      leaf.id,
    );
    expect(await runScenario({ reconnect: true })).toContain(leaf.id);
    expect(await runScenario({ resumedOrganization: true })).toContain(leaf.id);
    expect(await runScenario({ hasLocalChild: true })).toContain(leaf.id);
  } finally {
    await close();
  }
});

test("a child created after an empty-leaf snapshot is discovered by the post-acknowledgement reconnect crawl", async () => {
  const { close, execSql } = await createTestExecSql("empty-leaf-late-child");
  const root = containerItem("late-root", null, 0, true);
  const leaf = containerItem("late-leaf", root.id, 1, false);
  const lateChild = containerItem("late-child", leaf.id, 2, false);
  const directory = await createSignedContainerDirectory(
    [root, leaf, lateChild].map(
      ({ id, metadataDocumentId, organizationId, parentId }) => ({
        id,
        metadataDocumentId,
        organizationId,
        parentId,
      }),
    ),
  );

  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    let childCreatedOnServer = false;
    const seenParents: Array<string | null> = [];
    const state = {
      containersById: new Map<string, ContainerState>(),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: directory.resolveTrustedUserIdentity,
        apiClient: {
          getContainerWriterProjection: directory.getContainerWriterProjection,
          getCurrentPrincipalPolicy: async () => null,
          listContainerParentLanes: async (request: {
            lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
          }): Promise<ListContainerParentLanesResponse> => {
            for (const lane of request.lanes) seenParents.push(lane.parentId);
            return {
              results: request.lanes.map(({ laneId, parentId }) => ({
                laneId,
                page: {
                  hasMore: false,
                  items:
                    parentId === null
                      ? [root]
                      : parentId === root.id
                        ? [
                            childCreatedOnServer
                              ? { ...leaf, hasChildContainers: true }
                              : leaf,
                          ]
                        : parentId === leaf.id && childCreatedOnServer
                          ? [lateChild]
                          : [],
                  nextWatermark: {
                    id: `wm-${parentId ?? "root"}`,
                    updatedAt: timestamp,
                  },
                  tombstones: [],
                },
              })),
            };
          },
        },
        auth: { isAuthenticated: true, organizationId: root.organizationId },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;

    const host = {
      persistContainerState: async () => ({ status: "missing" as const }),
      updateSnapshot: () => {},
    };

    // Cold pull before WS acknowledgement: leaf hasChildContainers=false -> skipped
    // without marking leaf's parent lane checked.
    await hydrateRemoteContainers({
      followDiscoveredParentLanes: true,
      host,
      state,
    });
    expect(seenParents).toEqual([null, root.id]);
    expect(state.containersById.has(lateChild.id)).toBe(false);
    const watermarks = new ContainerSyncWatermarkRepository(execSql);
    const leafLane = createContainerParentSyncLane(leaf.id);
    expect(await watermarks.loadCheckRecords([leafLane])).toEqual([null]);

    // Peer creates lateChild after the parent listing's snapshot; acknowledged
    // reconnect catch-up crawls all held parent lanes, including leaf, and
    // records leaf's real server check.
    childCreatedOnServer = true;
    seenParents.length = 0;
    await hydrateRemoteContainers({
      followDiscoveredParentLanes: true,
      host,
      reconnect: { isCurrent: () => true, record: () => {} },
      state,
    });
    expect(seenParents).toContain(leaf.id);
    expect(state.containersById.has(lateChild.id)).toBe(true);
    const [afterReconnectCheck] = await watermarks.loadCheckRecords([leafLane]);
    expect(afterReconnectCheck).not.toBeNull();
  } finally {
    await close();
  }
});
