import { expect, test } from "bun:test";
import { createMockApiClient, createTestExecSql } from "@tearleads/test-utils";
import type {
  ListContainerParentLanesResponse,
  ListContainersResponse,
} from "@tearleads/validators/response";
import { createSignedContainerDirectory } from "../../../../test/helpers/data/signedContainerDirectory";
import { containerContentsOrganizationHost } from "../../../../test/helpers/workflows/containerContentsOrganizationHost";
import { withPrincipalPolicies } from "../../../../test/helpers/workflows/principalPolicyServiceFixture";
import { createDomainScope } from "../../../data/shared/domainScope";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  ContainerSyncWatermarkRepository,
  createContainerParentSyncLane,
  defaultContainerContentsPersistence,
} from "../containerPersistence";
import { hydrateRemoteContainers } from "./index";
import type { ContainerState, RemoteContainerHydrationState } from "./types";

const timestamp = "2026-01-01T00:00:00.000Z";

function loadRootWatermark(execSql: ExecSql) {
  return new ContainerSyncWatermarkRepository(execSql).loadWatermark(
    createContainerParentSyncLane(null),
  );
}

const signedDirectory = await createSignedContainerDirectory(
  ["failed", "trailing", "independent-new-container"].map((id) => ({
    id,
    parentId: null,
    organizationId: "organization-1",
    metadataDocumentId: `metadata-${id}`,
  })),
);

function remoteContainer(id: string): ListContainersResponse["items"][number] {
  return {
    createdAt: timestamp,
    depth: 0,
    effectiveAccessLevel: "write",
    id,
    metadataAccessEpoch: 1,
    metadataAccessStateHash: `access-${id}`,
    metadataDocumentId: `metadata-${id}`,
    metadataUpdateCount: 0,
    metadataReferencedPrincipals: [],
    organizationId: "organization-1",
    parentId: null,
    systemSlot: null,
    updatedAt: timestamp,
  };
}

function existingContainerState(): ContainerState {
  const remote = remoteContainer("failed");
  return {
    container: {
      id: remote.id,
      icon: null,
      metadataDocumentId: remote.metadataDocumentId,
      name: "Failed",
      organizationId: remote.organizationId,
      parentId: remote.parentId,
      updatedAt: remote.updatedAt,
    },
    doc: {},
    record: {
      accessEpoch: remote.metadataAccessEpoch,
      accessStateHash: remote.metadataAccessStateHash,
      documentId: remote.metadataDocumentId,
      id: remote.id,
      metadataUpdates: "",
      snapshotEndVersion: "",
    },
  } as unknown as ContainerState;
}

test("a failed page upsert does not checkpoint or skip trailing containers", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-hydration-page-failure",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const existingState = existingContainerState();
    const pageWatermark = {
      id: "page-end",
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    const state = {
      containersById: new Map([[existingState.container.id, existingState]]),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: signedDirectory.resolveTrustedUserIdentity,
        apiClient: createMockApiClient({
          getContainerWriterProjection:
            signedDirectory.getContainerWriterProjection,
          getCurrentPrincipalPolicy: async () => null,
          listContainerParentLanes: async (request: {
            lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
          }): Promise<ListContainerParentLanesResponse> => ({
            results: request.lanes.map(({ laneId, parentId }) => ({
              laneId,
              page: {
                hasMore: false,
                items:
                  parentId === null
                    ? [remoteContainer("failed"), remoteContainer("trailing")]
                    : [],
                nextWatermark: pageWatermark,
                tombstones: [],
              },
            })),
          }),
        }),
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;

    await hydrateRemoteContainers({
      host: {
        persistContainerState: async () => ({ status: "missing" }),
        updateSnapshot: () => {},
      },
      parentIds: [null],
      state,
    });

    expect(state.containersById.has("failed")).toBe(false);
    expect(state.containersById.has("trailing")).toBe(true);
    await expect(
      defaultContainerContentsPersistence.containerExists(execSql, "trailing"),
    ).resolves.toBe(true);
    await expect(loadRootWatermark(execSql)).resolves.toBeNull();
    expect(state.rootLaneHydrated).not.toBe(true);
  } finally {
    await close();
  }
});

test("a fetched page cannot resurrect a container deleted before apply", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-hydration-delete-before-apply",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const existingState = existingContainerState();
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      existingState.container,
      existingState.record,
    );
    const pageWatermark = {
      id: "stale-page-end",
      updatedAt: "2026-01-02T00:00:00.000Z",
    };
    const state = {
      containersById: new Map([[existingState.container.id, existingState]]),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: signedDirectory.resolveTrustedUserIdentity,
        apiClient: createMockApiClient({
          getContainerWriterProjection:
            signedDirectory.getContainerWriterProjection,
          getCurrentPrincipalPolicy: async () => null,
          listContainerParentLanes: async (request: {
            lanes: ReadonlyArray<{ laneId: string }>;
          }): Promise<ListContainerParentLanesResponse> => {
            state.containersById.delete(existingState.container.id);
            await defaultContainerContentsPersistence.deleteContainer(
              execSql,
              existingState.container.id,
            );
            return {
              results: request.lanes.map(({ laneId }) => ({
                laneId,
                page: {
                  hasMore: false,
                  items: [remoteContainer(existingState.container.id)],
                  nextWatermark: pageWatermark,
                  tombstones: [],
                },
              })),
            };
          },
        }),
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;

    await hydrateRemoteContainers({
      host: {
        persistContainerState: async () => {
          throw new Error("stale page must stop before persistence");
        },
        updateSnapshot: () => {},
      },
      parentIds: [null],
      state,
    });

    expect(state.containersById.has(existingState.container.id)).toBe(false);
    await expect(
      defaultContainerContentsPersistence.containerExists(
        execSql,
        existingState.container.id,
      ),
    ).resolves.toBe(false);
    await expect(loadRootWatermark(execSql)).resolves.toBeNull();
    expect(state.rootLaneHydrated).not.toBe(true);
  } finally {
    await close();
  }
});

test("a fetched page cannot overwrite a container mutated in place during fetch", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-hydration-in-place-mutation",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const existingState = existingContainerState();
    const replacementDocumentId = "metadata-newer-local-state";
    const state = {
      containersById: new Map([[existingState.container.id, existingState]]),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: signedDirectory.resolveTrustedUserIdentity,
        apiClient: createMockApiClient({
          getContainerWriterProjection:
            signedDirectory.getContainerWriterProjection,
          getCurrentPrincipalPolicy: async () => null,
          listContainerParentLanes: async (request: {
            lanes: ReadonlyArray<{ laneId: string }>;
          }): Promise<ListContainerParentLanesResponse> => {
            existingState.record.documentId = replacementDocumentId;
            return {
              results: request.lanes.map(({ laneId }) => ({
                laneId,
                page: {
                  hasMore: false,
                  items: [remoteContainer(existingState.container.id)],
                  nextWatermark: {
                    id: "stale-in-place-page",
                    updatedAt: "2026-01-02T00:00:00.000Z",
                  },
                  tombstones: [],
                },
              })),
            };
          },
        }),
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;

    await hydrateRemoteContainers({
      host: {
        persistContainerState: async () => {
          throw new Error("stale page must stop before persistence");
        },
        updateSnapshot: () => {},
      },
      parentIds: [null],
      state,
    });

    expect(existingState.record.documentId).toBe(replacementDocumentId);
    await expect(loadRootWatermark(execSql)).resolves.toBeNull();
  } finally {
    await close();
  }
});

test("a stale page item does not starve an independent new container", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-hydration-partial-page-progress",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const existingState = existingContainerState();
    await defaultContainerContentsPersistence.saveContainer(
      execSql,
      existingState.container,
      existingState.record,
    );
    const newContainer = remoteContainer("independent-new-container");
    const state = {
      containersById: new Map([[existingState.container.id, existingState]]),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: signedDirectory.resolveTrustedUserIdentity,
        apiClient: createMockApiClient({
          getContainerWriterProjection:
            signedDirectory.getContainerWriterProjection,
          getCurrentPrincipalPolicy: async () => null,
          listContainerParentLanes: async (request: {
            lanes: ReadonlyArray<{ laneId: string; parentId: string | null }>;
          }): Promise<ListContainerParentLanesResponse> => {
            existingState.record.documentId = "newer-local-metadata";
            return {
              results: request.lanes.map(({ laneId, parentId }) => ({
                laneId,
                page: {
                  hasMore: false,
                  items:
                    parentId === null
                      ? [
                          remoteContainer(existingState.container.id),
                          newContainer,
                        ]
                      : [],
                  nextWatermark: {
                    id: "partial-page-end",
                    updatedAt: "2026-01-02T00:00:00.000Z",
                  },
                  tombstones: [],
                },
              })),
            };
          },
        }),
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;

    await hydrateRemoteContainers({
      host: {
        persistContainerState: async () => {
          throw new Error("stale existing item must not persist");
        },
        updateSnapshot: () => {},
      },
      parentIds: [null],
      state,
    });

    expect(existingState.record.documentId).toBe("newer-local-metadata");
    expect(state.containersById.has(newContainer.id)).toBe(true);
    await expect(
      defaultContainerContentsPersistence.containerExists(
        execSql,
        newContainer.id,
      ),
    ).resolves.toBe(true);
    await expect(loadRootWatermark(execSql)).resolves.toBeNull();
  } finally {
    await close();
  }
});

test("a stale tombstone cannot delete a container restored during fetch", async () => {
  const { close, execSql } = await createTestExecSql(
    "container-hydration-stale-tombstone",
  );
  try {
    await defaultContainerContentsPersistence.ensureSchema(execSql);
    const restoredState = existingContainerState();
    const state = {
      containersById: new Map<string, ContainerState>(),
      persistence: defaultContainerContentsPersistence,
      runtime: withPrincipalPolicies({
        organizations: containerContentsOrganizationHost,
        resolveTrustedUserIdentity: signedDirectory.resolveTrustedUserIdentity,
        apiClient: createMockApiClient({
          getContainerWriterProjection:
            signedDirectory.getContainerWriterProjection,
          getCurrentPrincipalPolicy: async () => null,
          listContainerParentLanes: async (request: {
            lanes: ReadonlyArray<{ laneId: string }>;
          }): Promise<ListContainerParentLanesResponse> => {
            await defaultContainerContentsPersistence.saveContainer(
              execSql,
              restoredState.container,
              restoredState.record,
            );
            state.containersById.set(restoredState.container.id, restoredState);
            return {
              results: request.lanes.map(({ laneId }) => ({
                laneId,
                page: {
                  hasMore: false,
                  items: [],
                  nextWatermark: {
                    id: "stale-tombstone-page",
                    updatedAt: "2026-01-02T00:00:00.000Z",
                  },
                  tombstones: [
                    {
                      containerId: restoredState.container.id,
                      depth: 0,
                      parentId: null,
                      reason: "access_revoked",
                      updatedAt: timestamp,
                    },
                  ],
                },
              })),
            };
          },
        }),
        auth: { isAuthenticated: true },
        infra: { dbStatus: "ready", execSql },
        state: { domainScope: createDomainScope(), online: true },
        util: { log: () => {} },
      }),
    } as unknown as RemoteContainerHydrationState;

    await hydrateRemoteContainers({
      host: {
        persistContainerState: async () => {
          throw new Error("tombstone-only page must not persist");
        },
        updateSnapshot: () => {},
      },
      parentIds: [null],
      state,
    });

    expect(state.containersById.get(restoredState.container.id)).toBe(
      restoredState,
    );
    await expect(
      defaultContainerContentsPersistence.containerExists(
        execSql,
        restoredState.container.id,
      ),
    ).resolves.toBe(true);
    await expect(loadRootWatermark(execSql)).resolves.toBeNull();
  } finally {
    await close();
  }
});
