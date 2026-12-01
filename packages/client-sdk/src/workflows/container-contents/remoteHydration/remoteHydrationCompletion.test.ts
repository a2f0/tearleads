import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type {
  DecodedContainerWriterProjectionBatchItem,
  ListContainerParentLanesResponse,
  ListContainersResponse,
} from "@tearleads/validators/response";
import { createSignedContainerDirectory } from "../../../../test/helpers/data/signedContainerDirectory";
import { withPrincipalPolicies } from "../../../../test/helpers/workflows/principalPolicyServiceFixture";
import { createDomainScope } from "../../../data/shared/domainScope";
import { containerContentsOrganizationHost } from "../../organizations/containerContentsHost";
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
    const leafLanes = [emptyLeafD1, leafA, leafB].map((leaf) =>
      createContainerParentSyncLane(leaf.id),
    );
    const checks = await watermarks.loadCheckRecords(leafLanes);
    expect(checks.every((check) => check !== null)).toBe(true);
    for (const lane of leafLanes) {
      expect(await watermarks.loadWatermark(lane)).toBeNull();
    }
  } finally {
    await close();
  }
});
