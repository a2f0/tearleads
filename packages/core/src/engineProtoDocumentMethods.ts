import type { EngineDomainMethods } from "./engineCommandTypes";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import {
  buildCopyDocumentRequest,
  buildListDocumentHistoryRequest,
  buildPurgeDocumentRequest,
  buildRelinkDocumentRequest,
  buildRestoreDocumentContentRequest,
  buildRunIndexBackfillBatchRequest,
  buildSaveDocumentRequest,
  mapCheckedDocumentFile,
  mapCopyDocumentResponse,
  mapDeleteDocumentResponse,
  mapDocumentHistoryItem,
  mapPurgeDocumentResponse,
  mapReadDocumentResponse,
  mapRelinkDocumentResponse,
  mapRestoreDocumentContentResponse,
  mapRunIndexBackfillBatchResponse,
  mapSaveDocumentResponse,
  toProtoLocalCopyCondition,
} from "./engineProtoDocumentMappers";
import {
  buildInspectDocumentBlameRequest,
  buildListDocumentAttributionRequest,
  mapDocumentSummary,
  mapInspectDocumentBlameResponse,
  mapListDocumentAttributionResponse,
} from "./engineProtoDocumentShared";
import type { AsyncifyMethods } from "./transport";

export type EngineProtoDocumentMethodKey =
  | "saveDocument"
  | "copyDocument"
  | "checkDocumentFiles"
  | "readDocument"
  | "deleteDocument"
  | "listDocuments"
  | "listDocumentContainerLinks"
  | "listDocumentHistory"
  | "purgeDocument"
  | "relinkDocument"
  | "restoreDocumentContent"
  | "runIndexBackfillBatch"
  | "inspectDocumentBlame"
  | "listDocumentAttribution";

type EngineDocumentMethods = Pick<
  EngineDomainMethods,
  EngineProtoDocumentMethodKey
>;

type AsyncDocumentMethods = AsyncifyMethods<EngineDocumentMethods>;

function createDocumentAttributionProtoMethods(
  clients: EngineProtoClients,
): Pick<
  EngineDocumentMethods,
  "inspectDocumentBlame" | "listDocumentAttribution"
> {
  return {
    inspectDocumentBlame(params) {
      return mapInspectDocumentBlameResponse(
        clients.documents.inspectDocumentBlame(
          buildInspectDocumentBlameRequest(params),
        ),
      );
    },
    listDocumentAttribution(params) {
      return mapListDocumentAttributionResponse(
        clients.documents.listDocumentAttribution(
          buildListDocumentAttributionRequest(params),
        ),
      );
    },
  };
}

function createAsyncDocumentAttributionProtoMethods(
  clients: AsyncEngineProtoClients,
): Pick<
  AsyncDocumentMethods,
  "inspectDocumentBlame" | "listDocumentAttribution"
> {
  return {
    async inspectDocumentBlame(params) {
      return mapInspectDocumentBlameResponse(
        await clients.documents.inspectDocumentBlame(
          buildInspectDocumentBlameRequest(params),
        ),
      );
    },
    async listDocumentAttribution(params) {
      return mapListDocumentAttributionResponse(
        await clients.documents.listDocumentAttribution(
          buildListDocumentAttributionRequest(params),
        ),
      );
    },
  };
}

export function createDocumentProtoMethods(
  clients: EngineProtoClients,
  runtimePeerSeed: string,
): EngineDocumentMethods {
  return {
    ...createDocumentAttributionProtoMethods(clients),
    checkDocumentFiles(localId, files) {
      return clients.documents
        .checkDocumentFiles({ files: [...files], localId })
        .files.map(mapCheckedDocumentFile);
    },
    copyDocument(params) {
      return mapCopyDocumentResponse(
        clients.documents.copyDocument(
          buildCopyDocumentRequest(params, runtimePeerSeed),
        ),
      );
    },
    deleteDocument(localId, options) {
      return mapDeleteDocumentResponse(
        clients.documents.deleteDocument({
          force: options?.force === true,
          localId,
          onlyIf: toProtoLocalCopyCondition(options?.onlyIf),
          purgeBlobs: options?.purgeBlobs === true,
        }),
      );
    },
    listDocumentContainerLinks(localId) {
      return [
        ...clients.documents.listDocumentContainerLinks({ localId })
          .containerIds,
      ];
    },
    listDocumentHistory(localId, options) {
      return clients.documents
        .listDocumentHistory(buildListDocumentHistoryRequest(localId, options))
        .updates.map(mapDocumentHistoryItem);
    },
    listDocuments(containerId) {
      return clients.documents
        .listDocuments({ containerId })
        .documents.map(mapDocumentSummary);
    },
    purgeDocument(localId, documentId, options) {
      return mapPurgeDocumentResponse(
        clients.documents.purgeDocument(
          buildPurgeDocumentRequest(localId, documentId, options),
        ),
      );
    },
    readDocument(localId) {
      return mapReadDocumentResponse(
        clients.documents.readDocument({ localId }),
      );
    },
    relinkDocument(params) {
      return mapRelinkDocumentResponse(
        clients.documents.relinkDocument(buildRelinkDocumentRequest(params)),
      );
    },
    restoreDocumentContent(params) {
      return mapRestoreDocumentContentResponse(
        clients.documents.restoreDocumentContent(
          buildRestoreDocumentContentRequest(params, runtimePeerSeed),
        ),
      );
    },
    runIndexBackfillBatch(options) {
      return mapRunIndexBackfillBatchResponse(
        clients.documents.runIndexBackfillBatch(
          buildRunIndexBackfillBatchRequest(options),
        ),
      );
    },
    saveDocument(params) {
      return mapSaveDocumentResponse(
        clients.documents.saveDocument(
          buildSaveDocumentRequest(params, runtimePeerSeed),
        ),
      );
    },
  };
}

export function createAsyncDocumentProtoMethods(
  clients: AsyncEngineProtoClients,
  runtimePeerSeed: string,
): AsyncDocumentMethods {
  return {
    ...createAsyncDocumentAttributionProtoMethods(clients),
    async checkDocumentFiles(localId, files) {
      const checked = await clients.documents.checkDocumentFiles({
        files: [...files],
        localId,
      });
      return checked.files.map(mapCheckedDocumentFile);
    },
    async copyDocument(params) {
      return mapCopyDocumentResponse(
        await clients.documents.copyDocument(
          buildCopyDocumentRequest(params, runtimePeerSeed),
        ),
      );
    },
    async deleteDocument(localId, options) {
      return mapDeleteDocumentResponse(
        await clients.documents.deleteDocument({
          force: options?.force === true,
          localId,
          onlyIf: toProtoLocalCopyCondition(options?.onlyIf),
          purgeBlobs: options?.purgeBlobs === true,
        }),
      );
    },
    async listDocumentContainerLinks(localId) {
      return [
        ...(await clients.documents.listDocumentContainerLinks({ localId }))
          .containerIds,
      ];
    },
    async listDocumentHistory(localId, options) {
      return (
        await clients.documents.listDocumentHistory(
          buildListDocumentHistoryRequest(localId, options),
        )
      ).updates.map(mapDocumentHistoryItem);
    },
    async listDocuments(containerId) {
      return (
        await clients.documents.listDocuments({ containerId })
      ).documents.map(mapDocumentSummary);
    },
    async purgeDocument(localId, documentId, options) {
      return mapPurgeDocumentResponse(
        await clients.documents.purgeDocument(
          buildPurgeDocumentRequest(localId, documentId, options),
        ),
      );
    },
    async readDocument(localId) {
      return mapReadDocumentResponse(
        await clients.documents.readDocument({ localId }),
      );
    },
    async relinkDocument(params) {
      return mapRelinkDocumentResponse(
        await clients.documents.relinkDocument(
          buildRelinkDocumentRequest(params),
        ),
      );
    },
    async restoreDocumentContent(params) {
      return mapRestoreDocumentContentResponse(
        await clients.documents.restoreDocumentContent(
          buildRestoreDocumentContentRequest(params, runtimePeerSeed),
        ),
      );
    },
    async runIndexBackfillBatch(options) {
      return mapRunIndexBackfillBatchResponse(
        await clients.documents.runIndexBackfillBatch(
          buildRunIndexBackfillBatchRequest(options),
        ),
      );
    },
    async saveDocument(params) {
      return mapSaveDocumentResponse(
        await clients.documents.saveDocument(
          buildSaveDocumentRequest(params, runtimePeerSeed),
        ),
      );
    },
  };
}
