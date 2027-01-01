import type { EngineDomainMethods } from "../engine/engineCommandTypes";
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
  buildInspectDeletedRegionsRequest,
  buildInspectDeletedRowsRequest,
  buildInspectFieldHistoryRequest,
  buildInspectRowHistoryRequest,
  buildVerifyProvenanceBundleRequest,
  mapInspectDeletedRegionsResponse,
  mapInspectDeletedRowsResponse,
  mapInspectFieldHistoryResponse,
  mapInspectRowHistoryResponse,
  mapVerifyProvenanceBundleResponse,
} from "./engineProtoDocumentOplog";
import {
  buildInspectDocumentBlameRequest,
  buildListDocumentAttributionRequest,
  mapDocumentSummary,
  mapInspectDocumentBlameResponse,
  mapListDocumentAttributionResponse,
} from "./engineProtoDocumentShared";
import {
  createServiceRpcBinder,
  type ProtoMethodBindings,
} from "./engineProtoRpc";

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
  | "listDocumentAttribution"
  | "inspectFieldHistory"
  | "inspectRowHistory"
  | "inspectDeletedRegions"
  | "inspectDeletedRows"
  | "verifyProvenanceBundle";

type EngineDocumentMethods = Pick<
  EngineDomainMethods,
  EngineProtoDocumentMethodKey
>;

type AttributionMethodKey =
  | "inspectDocumentBlame"
  | "listDocumentAttribution"
  | "inspectFieldHistory"
  | "inspectRowHistory"
  | "inspectDeletedRegions"
  | "inspectDeletedRows"
  | "verifyProvenanceBundle";

function createDocumentAttributionBindings(
  documents: ReturnType<typeof createServiceRpcBinder<"documents">>,
) {
  return documents.bind<Pick<EngineDocumentMethods, AttributionMethodKey>>()({
    inspectDeletedRegions: [
      buildInspectDeletedRegionsRequest,
      mapInspectDeletedRegionsResponse,
    ],
    inspectDeletedRows: [
      buildInspectDeletedRowsRequest,
      mapInspectDeletedRowsResponse,
    ],
    inspectDocumentBlame: [
      buildInspectDocumentBlameRequest,
      mapInspectDocumentBlameResponse,
    ],
    inspectFieldHistory: [
      buildInspectFieldHistoryRequest,
      mapInspectFieldHistoryResponse,
    ],
    inspectRowHistory: [
      buildInspectRowHistoryRequest,
      mapInspectRowHistoryResponse,
    ],
    listDocumentAttribution: [
      buildListDocumentAttributionRequest,
      mapListDocumentAttributionResponse,
    ],
    verifyProvenanceBundle: [
      buildVerifyProvenanceBundleRequest,
      mapVerifyProvenanceBundleResponse,
    ],
  });
}

export function createDocumentProtoBindings(
  runtimePeerSeed: string,
): ProtoMethodBindings<EngineDocumentMethods, "documents"> {
  const documents = createServiceRpcBinder("documents");
  return {
    ...createDocumentAttributionBindings(documents),
    ...documents.bind<Omit<EngineDocumentMethods, AttributionMethodKey>>()({
      checkDocumentFiles: [
        (localId, files) => ({ files: [...files], localId }),
        (res) => res.files.map(mapCheckedDocumentFile),
      ],
      copyDocument: [
        (params) => buildCopyDocumentRequest(params, runtimePeerSeed),
        mapCopyDocumentResponse,
      ],
      deleteDocument: [
        (localId, options) => ({
          force: options?.force === true,
          localId,
          onlyIf: toProtoLocalCopyCondition(options?.onlyIf),
          purgeBlobs: options?.purgeBlobs === true,
        }),
        mapDeleteDocumentResponse,
      ],
      listDocumentContainerLinks: [
        (localId) => ({ localId }),
        (res) => [...res.containerIds],
      ],
      listDocumentHistory: [
        buildListDocumentHistoryRequest,
        (res) => res.updates.map(mapDocumentHistoryItem),
      ],
      listDocuments: [
        (containerId) => ({ containerId }),
        (res) => res.documents.map(mapDocumentSummary),
      ],
      purgeDocument: [buildPurgeDocumentRequest, mapPurgeDocumentResponse],
      readDocument: [(localId) => ({ localId }), mapReadDocumentResponse],
      relinkDocument: [buildRelinkDocumentRequest, mapRelinkDocumentResponse],
      restoreDocumentContent: [
        (params) => buildRestoreDocumentContentRequest(params, runtimePeerSeed),
        mapRestoreDocumentContentResponse,
      ],
      runIndexBackfillBatch: [
        buildRunIndexBackfillBatchRequest,
        mapRunIndexBackfillBatchResponse,
      ],
      saveDocument: [
        (params) => buildSaveDocumentRequest(params, runtimePeerSeed),
        mapSaveDocumentResponse,
      ],
    }),
  };
}
