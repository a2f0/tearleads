import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { EngineFindDocumentSummaryOptions } from "../engine/engineQueryTypes";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import {
  mapDocumentSummary,
  mapLoadedDocumentSummary,
} from "./engineProtoDocumentShared";
import {
  buildListItemWindowRequest,
  mapListItemWindowResponse,
} from "./engineProtoItemWindowMappers";
import {
  buildListContactIdentityCandidatesRequest,
  buildListPendingWritesRequest,
  mapCompletedDownloadItem,
  mapContactSummary,
  mapDocumentSyncStateResponse,
  mapIdentityCandidate,
  mapPendingDownloadItem,
  mapPendingWritesResponse,
} from "./engineProtoQueryListMappers";
import {
  buildDigestDocumentsRequest,
  buildListAllDocumentsRequest,
  buildListCalendarSourcesRequest,
  buildQueryCalendarRequest,
  buildSearchDocumentsRequest,
  mapCalendarItem,
  mapDigestDocumentFoldersResponse,
  mapDigestDocumentsResponse,
  mapListAllDocumentsResponse,
  mapListCalendarSourcesResponse,
  mapQueryCalendarResponse,
  mapSearchDocumentsResponse,
} from "./engineProtoQueryMappers";
import {
  createServiceRpcBinder,
  type ProtoMethodBindings,
} from "./engineProtoRpc";

export type EngineProtoQueryMethodKey =
  | "clearDownloadHistory"
  | "confirmHeldPlace"
  | "digestDocumentFolders"
  | "digestDocuments"
  | "dismissLocalSyncNotice"
  | "findDocumentSummary"
  | "listAllDocuments"
  | "listCalendarSources"
  | "listContactIdentityCandidates"
  | "listContacts"
  | "listDocumentFinalVoidUpdateIds"
  | "listDownloadHistory"
  | "listPendingDownloads"
  | "listItemWindow"
  | "listPendingWrites"
  | "loadDocumentSummary"
  | "loadDocumentSyncState"
  | "queryCalendar"
  | "queryCalendarDetailed"
  | "searchDocuments"
  | "searchDocumentsDetailed";

type SyncQueryProtoMethods = Pick<
  EngineDomainMethods,
  EngineProtoQueryMethodKey
>;

function buildFindDocumentSummaryRequest(
  documentId: string,
  options: EngineFindDocumentSummaryOptions | undefined,
) {
  return {
    documentId,
    requireHydrated: options?.requireHydrated === true,
    ...(options?.containerId !== undefined
      ? { containerId: options.containerId }
      : {}),
  };
}

type QueryBinder = ReturnType<typeof createServiceRpcBinder<"queries">>;

type CoreQueryMethodKey =
  | "clearDownloadHistory"
  | "confirmHeldPlace"
  | "digestDocumentFolders"
  | "digestDocuments"
  | "dismissLocalSyncNotice"
  | "findDocumentSummary"
  | "listAllDocuments"
  | "listCalendarSources"
  | "listContactIdentityCandidates"
  | "listContacts"
  | "listDocumentFinalVoidUpdateIds";

function createCoreQueryProtoBindings(queries: QueryBinder) {
  return queries.bind<Pick<SyncQueryProtoMethods, CoreQueryMethodKey>>()({
    clearDownloadHistory: [() => ({}), (res) => ({ cleared: res.cleared })],
    confirmHeldPlace: [
      (input) => ({
        appKind: input.appKind,
        heldPath: input.heldPath,
        localId: input.localId,
      }),
      (res) => ({ confirmed: res.confirmed }),
    ],
    digestDocumentFolders: [() => ({}), mapDigestDocumentFoldersResponse],
    digestDocuments: [buildDigestDocumentsRequest, mapDigestDocumentsResponse],
    dismissLocalSyncNotice: [
      (id) => ({ id }),
      (res) => ({ dismissed: res.dismissed, id: res.id }),
    ],
    findDocumentSummary: [
      buildFindDocumentSummaryRequest,
      (res) => (res.document ? mapDocumentSummary(res.document) : null),
    ],
    listAllDocuments: [
      buildListAllDocumentsRequest,
      mapListAllDocumentsResponse,
    ],
    listCalendarSources: [
      buildListCalendarSourcesRequest,
      mapListCalendarSourcesResponse,
    ],
    listContactIdentityCandidates: [
      buildListContactIdentityCandidatesRequest,
      (res) => res.candidates.map(mapIdentityCandidate),
    ],
    listContacts: [
      (containerId, limit) => ({
        ...(containerId !== undefined ? { containerId } : {}),
        ...(limit !== undefined
          ? { limit: toOptionalUint32(limit, "limit") }
          : {}),
      }),
      (res) => res.contacts.map(mapContactSummary),
    ],
    listDocumentFinalVoidUpdateIds: [
      (documentId) => ({ documentId }),
      (res) => [...res.updateIds],
    ],
  });
}

function createSearchAndQueueQueryBindings(queries: QueryBinder) {
  return queries.bind<Omit<SyncQueryProtoMethods, CoreQueryMethodKey>>()({
    listDownloadHistory: [
      () => ({}),
      (res) => res.items.map(mapCompletedDownloadItem),
    ],
    listItemWindow: [buildListItemWindowRequest, mapListItemWindowResponse],
    listPendingDownloads: [
      () => ({}),
      (res) => res.items.map(mapPendingDownloadItem),
    ],
    listPendingWrites: [
      buildListPendingWritesRequest,
      mapPendingWritesResponse,
    ],
    loadDocumentSummary: [
      (localId, options) => ({
        localId,
        requireHydrated: options?.requireHydrated === true,
      }),
      mapLoadedDocumentSummary,
    ],
    loadDocumentSyncState: [
      (localId) => ({ localId }),
      mapDocumentSyncStateResponse,
    ],
    queryCalendar: [
      (startDate, endDate) => ({ endDate, startDate }),
      (res) => res.items.map(mapCalendarItem),
    ],
    queryCalendarDetailed: queries.rpc(
      "queryCalendar",
      buildQueryCalendarRequest,
      mapQueryCalendarResponse,
    ),
    searchDocuments: [
      (query, limit) => ({
        allowEmptyQuery: false,
        ...(limit !== undefined
          ? { limit: toOptionalUint32(limit, "limit") }
          : {}),
        query,
      }),
      (res) => [...res.localIds],
    ],
    searchDocumentsDetailed: queries.rpc(
      "searchDocuments",
      buildSearchDocumentsRequest,
      mapSearchDocumentsResponse,
    ),
  });
}

export function createQueryProtoBindings(): ProtoMethodBindings<
  SyncQueryProtoMethods,
  "queries"
> {
  const queries = createServiceRpcBinder("queries");
  return {
    ...createCoreQueryProtoBindings(queries),
    ...createSearchAndQueueQueryBindings(queries),
  };
}
