import type { EngineDomainMethods } from "./engineCommandTypes";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import {
  buildCreateChildContainerRequest,
  buildEnsureSystemContainerRequest,
  buildListRecoveryFoldersRequest,
  buildRenameContainerRequest,
  buildSearchContainersRequest,
  buildSetContainerIconRequest,
  buildSetPrimaryDocRequest,
  buildUpsertContainerRequest,
  encodeTombstoneReason,
  mapCancelContainerMoveResponse,
  mapContainerSummary,
  mapCreateChildResponse,
  mapDeleteContainerResponse,
  mapDeleteContainersResponse,
  mapEnsureSystemResponse,
  mapMoveContainerResponse,
  mapNodeResponse,
  mapPurgeContainerResponse,
  mapRecoveryFolder,
  mapTombstoneResponse,
} from "./engineProtoContainerMappers";
import type { AsyncifyMethods } from "./transport";

export type EngineProtoContainerMethodKey =
  | "bootstrapLocalRootContainer"
  | "getContainer"
  | "listContainers"
  | "listChildContainers"
  | "upsertContainer"
  | "deleteContainers"
  | "searchContainers"
  | "recordContainerTombstone"
  | "setContainerPrimaryDocument"
  | "listRecoveryFolders"
  | "discardRecoveryFolder"
  | "createChildContainer"
  | "ensureSystemContainer"
  | "renameContainer"
  | "setContainerIcon"
  | "moveContainer"
  | "cancelContainerMove"
  | "discardBlockedContainerCreate"
  | "deleteContainer"
  | "purgeContainer"
  | "emptyTrash";

type EngineContainerMethods = Pick<
  EngineDomainMethods,
  EngineProtoContainerMethodKey
>;

type AsyncContainerMethods = AsyncifyMethods<EngineContainerMethods>;

function buildBootstrapRequest(options?: {
  readonly containerId?: string;
  readonly organizationId?: string;
}) {
  return {
    ...(options?.containerId !== undefined
      ? { containerId: options.containerId }
      : {}),
    ...(options?.organizationId !== undefined
      ? { organizationId: options.organizationId }
      : {}),
  };
}

function createContainerCrudProtoMethods(
  clients: EngineProtoClients,
  runtimePeerSeed: string,
): Pick<
  EngineContainerMethods,
  | "bootstrapLocalRootContainer"
  | "deleteContainers"
  | "discardRecoveryFolder"
  | "getContainer"
  | "listChildContainers"
  | "listContainers"
  | "listRecoveryFolders"
  | "recordContainerTombstone"
  | "searchContainers"
  | "setContainerPrimaryDocument"
  | "upsertContainer"
> {
  return {
    bootstrapLocalRootContainer(options) {
      const res = clients.containers.bootstrapLocalRootContainer(
        buildBootstrapRequest(options),
      );
      return { containerId: res.containerId, created: res.created };
    },
    deleteContainers(ids, options) {
      return mapDeleteContainersResponse(
        clients.containers.deleteContainers({
          force: options?.force === true,
          ids: [...ids],
        }),
      );
    },
    discardRecoveryFolder(containerId, organizationId, expectedRevision) {
      const res = clients.containers.discardRecoveryFolder({
        containerId,
        expectedRevision,
        organizationId,
      });
      return { containerId: res.containerId, discarded: res.discarded };
    },
    getContainer(id) {
      const res = clients.containers.getContainer({ id });
      return res.container ? mapContainerSummary(res.container) : null;
    },
    listChildContainers(parentId) {
      return clients.containers
        .listChildContainers({ parentId })
        .containers.map(mapContainerSummary);
    },
    listContainers(organizationId) {
      return clients.containers
        .listContainers(organizationId !== undefined ? { organizationId } : {})
        .containers.map(mapContainerSummary);
    },
    listRecoveryFolders(options) {
      return clients.containers
        .listRecoveryFolders(buildListRecoveryFoldersRequest(options))
        .recoveryFolders.map(mapRecoveryFolder);
    },
    recordContainerTombstone(containerId, reason, updatedAt) {
      return mapTombstoneResponse(
        clients.containers.recordContainerTombstone({
          containerId,
          reason: encodeTombstoneReason(reason),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        }),
      );
    },
    searchContainers(query, limit) {
      return [
        ...clients.containers.searchContainers(
          buildSearchContainersRequest(query, limit),
        ).containerIds,
      ];
    },
    setContainerPrimaryDocument(params) {
      return mapNodeResponse(
        clients.containers.setContainerPrimaryDocument(
          buildSetPrimaryDocRequest(params, runtimePeerSeed),
        ),
        "setContainerPrimaryDocument",
      );
    },
    upsertContainer(params) {
      return {
        id: clients.containers.upsertContainer(
          buildUpsertContainerRequest(params),
        ).id,
      };
    },
  };
}

function createContainerMutationProtoMethods(
  clients: EngineProtoClients,
  runtimePeerSeed: string,
): Omit<
  EngineContainerMethods,
  | "bootstrapLocalRootContainer"
  | "deleteContainers"
  | "discardRecoveryFolder"
  | "getContainer"
  | "listChildContainers"
  | "listContainers"
  | "listRecoveryFolders"
  | "recordContainerTombstone"
  | "searchContainers"
  | "setContainerPrimaryDocument"
  | "upsertContainer"
> {
  return {
    cancelContainerMove(containerId) {
      return mapCancelContainerMoveResponse(
        clients.containers.cancelContainerMove({ containerId }),
      );
    },
    createChildContainer(params) {
      return mapCreateChildResponse(
        clients.containers.createChildContainer(
          buildCreateChildContainerRequest(params, runtimePeerSeed),
        ),
      );
    },
    deleteContainer(containerId, requiredAncestorId) {
      return mapDeleteContainerResponse(
        clients.containers.deleteContainer({
          containerId,
          ...(requiredAncestorId !== undefined ? { requiredAncestorId } : {}),
        }),
      );
    },
    discardBlockedContainerCreate(containerId) {
      const res = clients.containers.discardBlockedContainerCreate({
        containerId,
      });
      return { containerId: res.containerId, discarded: res.discarded };
    },
    emptyTrash(trashContainerId, continuation) {
      return mapPurgeContainerResponse(
        clients.containers.emptyTrash({
          trashContainerId,
          ...(continuation !== undefined ? { continuation } : {}),
        }),
        "emptyTrash",
      );
    },
    ensureSystemContainer(params) {
      return mapEnsureSystemResponse(
        clients.containers.ensureSystemContainer(
          buildEnsureSystemContainerRequest(params, runtimePeerSeed),
        ),
      );
    },
    moveContainer(containerId, targetParentId) {
      return mapMoveContainerResponse(
        clients.containers.moveContainer({ containerId, targetParentId }),
      );
    },
    purgeContainer(containerId, continuation) {
      return mapPurgeContainerResponse(
        clients.containers.purgeContainer({
          containerId,
          ...(continuation !== undefined ? { continuation } : {}),
        }),
        "purgeContainer",
      );
    },
    renameContainer(params) {
      return mapNodeResponse(
        clients.containers.renameContainer(
          buildRenameContainerRequest(params, runtimePeerSeed),
        ),
        "renameContainer",
      );
    },
    setContainerIcon(params) {
      return mapNodeResponse(
        clients.containers.setContainerIcon(
          buildSetContainerIconRequest(params, runtimePeerSeed),
        ),
        "setContainerIcon",
      );
    },
  };
}

export function createContainerProtoMethods(
  clients: EngineProtoClients,
  runtimePeerSeed: string,
): EngineContainerMethods {
  return {
    ...createContainerCrudProtoMethods(clients, runtimePeerSeed),
    ...createContainerMutationProtoMethods(clients, runtimePeerSeed),
  };
}

function createAsyncContainerCrudProtoMethods(
  clients: AsyncEngineProtoClients,
  runtimePeerSeed: string,
): Pick<
  AsyncContainerMethods,
  | "bootstrapLocalRootContainer"
  | "deleteContainers"
  | "discardRecoveryFolder"
  | "getContainer"
  | "listChildContainers"
  | "listContainers"
  | "listRecoveryFolders"
  | "recordContainerTombstone"
  | "searchContainers"
  | "setContainerPrimaryDocument"
  | "upsertContainer"
> {
  return {
    async bootstrapLocalRootContainer(options) {
      const res = await clients.containers.bootstrapLocalRootContainer(
        buildBootstrapRequest(options),
      );
      return { containerId: res.containerId, created: res.created };
    },
    async deleteContainers(ids, options) {
      return mapDeleteContainersResponse(
        await clients.containers.deleteContainers({
          force: options?.force === true,
          ids: [...ids],
        }),
      );
    },
    async discardRecoveryFolder(containerId, organizationId, expectedRevision) {
      const res = await clients.containers.discardRecoveryFolder({
        containerId,
        expectedRevision,
        organizationId,
      });
      return { containerId: res.containerId, discarded: res.discarded };
    },
    async getContainer(id) {
      const res = await clients.containers.getContainer({ id });
      return res.container ? mapContainerSummary(res.container) : null;
    },
    async listChildContainers(parentId) {
      return (
        await clients.containers.listChildContainers({ parentId })
      ).containers.map(mapContainerSummary);
    },
    async listContainers(organizationId) {
      return (
        await clients.containers.listContainers(
          organizationId !== undefined ? { organizationId } : {},
        )
      ).containers.map(mapContainerSummary);
    },
    async listRecoveryFolders(options) {
      return (
        await clients.containers.listRecoveryFolders(
          buildListRecoveryFoldersRequest(options),
        )
      ).recoveryFolders.map(mapRecoveryFolder);
    },
    async recordContainerTombstone(containerId, reason, updatedAt) {
      return mapTombstoneResponse(
        await clients.containers.recordContainerTombstone({
          containerId,
          reason: encodeTombstoneReason(reason),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        }),
      );
    },
    async searchContainers(query, limit) {
      return [
        ...(
          await clients.containers.searchContainers(
            buildSearchContainersRequest(query, limit),
          )
        ).containerIds,
      ];
    },
    async setContainerPrimaryDocument(params) {
      return mapNodeResponse(
        await clients.containers.setContainerPrimaryDocument(
          buildSetPrimaryDocRequest(params, runtimePeerSeed),
        ),
        "setContainerPrimaryDocument",
      );
    },
    async upsertContainer(params) {
      return {
        id: (
          await clients.containers.upsertContainer(
            buildUpsertContainerRequest(params),
          )
        ).id,
      };
    },
  };
}

function createAsyncContainerMutationProtoMethods(
  clients: AsyncEngineProtoClients,
  runtimePeerSeed: string,
): Omit<
  AsyncContainerMethods,
  | "bootstrapLocalRootContainer"
  | "deleteContainers"
  | "discardRecoveryFolder"
  | "getContainer"
  | "listChildContainers"
  | "listContainers"
  | "listRecoveryFolders"
  | "recordContainerTombstone"
  | "searchContainers"
  | "setContainerPrimaryDocument"
  | "upsertContainer"
> {
  return {
    async cancelContainerMove(containerId) {
      return mapCancelContainerMoveResponse(
        await clients.containers.cancelContainerMove({ containerId }),
      );
    },
    async createChildContainer(params) {
      return mapCreateChildResponse(
        await clients.containers.createChildContainer(
          buildCreateChildContainerRequest(params, runtimePeerSeed),
        ),
      );
    },
    async deleteContainer(containerId, requiredAncestorId) {
      return mapDeleteContainerResponse(
        await clients.containers.deleteContainer({
          containerId,
          ...(requiredAncestorId !== undefined ? { requiredAncestorId } : {}),
        }),
      );
    },
    async discardBlockedContainerCreate(containerId) {
      const res = await clients.containers.discardBlockedContainerCreate({
        containerId,
      });
      return { containerId: res.containerId, discarded: res.discarded };
    },
    async emptyTrash(trashContainerId, continuation) {
      return mapPurgeContainerResponse(
        await clients.containers.emptyTrash({
          trashContainerId,
          ...(continuation !== undefined ? { continuation } : {}),
        }),
        "emptyTrash",
      );
    },
    async ensureSystemContainer(params) {
      return mapEnsureSystemResponse(
        await clients.containers.ensureSystemContainer(
          buildEnsureSystemContainerRequest(params, runtimePeerSeed),
        ),
      );
    },
    async moveContainer(containerId, targetParentId) {
      return mapMoveContainerResponse(
        await clients.containers.moveContainer({ containerId, targetParentId }),
      );
    },
    async purgeContainer(containerId, continuation) {
      return mapPurgeContainerResponse(
        await clients.containers.purgeContainer({
          containerId,
          ...(continuation !== undefined ? { continuation } : {}),
        }),
        "purgeContainer",
      );
    },
    async renameContainer(params) {
      return mapNodeResponse(
        await clients.containers.renameContainer(
          buildRenameContainerRequest(params, runtimePeerSeed),
        ),
        "renameContainer",
      );
    },
    async setContainerIcon(params) {
      return mapNodeResponse(
        await clients.containers.setContainerIcon(
          buildSetContainerIconRequest(params, runtimePeerSeed),
        ),
        "setContainerIcon",
      );
    },
  };
}

export function createAsyncContainerProtoMethods(
  clients: AsyncEngineProtoClients,
  runtimePeerSeed: string,
): AsyncContainerMethods {
  return {
    ...createAsyncContainerCrudProtoMethods(clients, runtimePeerSeed),
    ...createAsyncContainerMutationProtoMethods(clients, runtimePeerSeed),
  };
}
