import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import type { EngineFindDocumentSummaryOptions } from "../engine/engineQueryTypes";
import type { AsyncifyMethods } from "../transport";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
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
type AsyncQueryProtoMethods = AsyncifyMethods<SyncQueryProtoMethods>;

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

type DocumentSummaryMethodKey = "findDocumentSummary" | "loadDocumentSummary";

function createDocumentSummaryMethods(
  clients: EngineProtoClients,
): Pick<SyncQueryProtoMethods, DocumentSummaryMethodKey> {
  return {
    findDocumentSummary(documentId, options) {
      const res = clients.queries.findDocumentSummary(
        buildFindDocumentSummaryRequest(documentId, options),
      );
      return res.document ? mapDocumentSummary(res.document) : null;
    },
    loadDocumentSummary(localId, options) {
      const res = clients.queries.loadDocumentSummary({
        localId,
        requireHydrated: options?.requireHydrated === true,
      });
      return mapLoadedDocumentSummary(res);
    },
  };
}

function createAsyncDocumentSummaryMethods(
  clients: AsyncEngineProtoClients,
): Pick<AsyncQueryProtoMethods, DocumentSummaryMethodKey> {
  return {
    async findDocumentSummary(documentId, options) {
      const res = await clients.queries.findDocumentSummary(
        buildFindDocumentSummaryRequest(documentId, options),
      );
      return res.document ? mapDocumentSummary(res.document) : null;
    },
    async loadDocumentSummary(localId, options) {
      const res = await clients.queries.loadDocumentSummary({
        localId,
        requireHydrated: options?.requireHydrated === true,
      });
      return mapLoadedDocumentSummary(res);
    },
  };
}

type DocumentDigestMethodKey = "digestDocumentFolders" | "digestDocuments";

function createDocumentDigestMethods(
  clients: EngineProtoClients,
): Pick<SyncQueryProtoMethods, DocumentDigestMethodKey> {
  return {
    digestDocumentFolders() {
      return mapDigestDocumentFoldersResponse(
        clients.queries.digestDocumentFolders({}),
      );
    },
    digestDocuments(options) {
      return mapDigestDocumentsResponse(
        clients.queries.digestDocuments(buildDigestDocumentsRequest(options)),
      );
    },
  };
}

function createAsyncDocumentDigestMethods(
  clients: AsyncEngineProtoClients,
): Pick<AsyncQueryProtoMethods, DocumentDigestMethodKey> {
  return {
    async digestDocumentFolders() {
      return mapDigestDocumentFoldersResponse(
        await clients.queries.digestDocumentFolders({}),
      );
    },
    async digestDocuments(options) {
      return mapDigestDocumentsResponse(
        await clients.queries.digestDocuments(
          buildDigestDocumentsRequest(options),
        ),
      );
    },
  };
}

function createPendingQueueProtoMethods(
  clients: EngineProtoClients,
): Pick<
  SyncQueryProtoMethods,
  | "clearDownloadHistory"
  | "confirmHeldPlace"
  | "dismissLocalSyncNotice"
  | "listDownloadHistory"
  | "listPendingDownloads"
  | "listPendingWrites"
  | "loadDocumentSyncState"
> {
  return {
    clearDownloadHistory() {
      const res = clients.queries.clearDownloadHistory({});
      return { cleared: res.cleared };
    },
    confirmHeldPlace(input) {
      const res = clients.queries.confirmHeldPlace({
        appKind: input.appKind,
        heldPath: input.heldPath,
        localId: input.localId,
      });
      return { confirmed: res.confirmed };
    },
    dismissLocalSyncNotice(id) {
      const res = clients.queries.dismissLocalSyncNotice({ id });
      return { dismissed: res.dismissed, id: res.id };
    },
    listDownloadHistory() {
      return clients.queries
        .listDownloadHistory({})
        .items.map(mapCompletedDownloadItem);
    },
    listPendingDownloads() {
      return clients.queries
        .listPendingDownloads({})
        .items.map(mapPendingDownloadItem);
    },
    listPendingWrites(options) {
      return mapPendingWritesResponse(
        clients.queries.listPendingWrites(
          buildListPendingWritesRequest(options),
        ),
      );
    },
    loadDocumentSyncState(localId) {
      return mapDocumentSyncStateResponse(
        clients.queries.loadDocumentSyncState({ localId }),
      );
    },
  };
}

function createAsyncPendingQueueProtoMethods(
  clients: AsyncEngineProtoClients,
): Pick<
  AsyncQueryProtoMethods,
  | "clearDownloadHistory"
  | "confirmHeldPlace"
  | "dismissLocalSyncNotice"
  | "listDownloadHistory"
  | "listPendingDownloads"
  | "listPendingWrites"
  | "loadDocumentSyncState"
> {
  return {
    async clearDownloadHistory() {
      const res = await clients.queries.clearDownloadHistory({});
      return { cleared: res.cleared };
    },
    async confirmHeldPlace(input) {
      const res = await clients.queries.confirmHeldPlace({
        appKind: input.appKind,
        heldPath: input.heldPath,
        localId: input.localId,
      });
      return { confirmed: res.confirmed };
    },
    async dismissLocalSyncNotice(id) {
      const res = await clients.queries.dismissLocalSyncNotice({ id });
      return { dismissed: res.dismissed, id: res.id };
    },
    async listDownloadHistory() {
      const res = await clients.queries.listDownloadHistory({});
      return res.items.map(mapCompletedDownloadItem);
    },
    async listPendingDownloads() {
      const res = await clients.queries.listPendingDownloads({});
      return res.items.map(mapPendingDownloadItem);
    },
    async listPendingWrites(options) {
      return mapPendingWritesResponse(
        await clients.queries.listPendingWrites(
          buildListPendingWritesRequest(options),
        ),
      );
    },
    async loadDocumentSyncState(localId) {
      return mapDocumentSyncStateResponse(
        await clients.queries.loadDocumentSyncState({ localId }),
      );
    },
  };
}

export function createQueryProtoMethods(
  clients: EngineProtoClients,
): SyncQueryProtoMethods {
  return {
    ...createDocumentDigestMethods(clients),
    ...createDocumentSummaryMethods(clients),
    ...createPendingQueueProtoMethods(clients),
    listItemWindow(input) {
      return mapListItemWindowResponse(
        clients.queries.listItemWindow(buildListItemWindowRequest(input)),
      );
    },
    listAllDocuments(options) {
      return mapListAllDocumentsResponse(
        clients.queries.listAllDocuments(buildListAllDocumentsRequest(options)),
      );
    },
    listCalendarSources(options) {
      return mapListCalendarSourcesResponse(
        clients.queries.listCalendarSources(
          buildListCalendarSourcesRequest(options),
        ),
      );
    },
    listContactIdentityCandidates(options) {
      return clients.queries
        .listContactIdentityCandidates(
          buildListContactIdentityCandidatesRequest(options),
        )
        .candidates.map(mapIdentityCandidate);
    },
    listContacts(containerId, limit) {
      return clients.queries
        .listContacts({
          ...(containerId !== undefined ? { containerId } : {}),
          ...(limit !== undefined
            ? { limit: toOptionalUint32(limit, "limit") }
            : {}),
        })
        .contacts.map(mapContactSummary);
    },
    listDocumentFinalVoidUpdateIds(documentId) {
      return [
        ...clients.queries.listDocumentFinalVoidUpdateIds({ documentId })
          .updateIds,
      ];
    },
    queryCalendar(startDate, endDate) {
      return clients.queries
        .queryCalendar({ endDate, startDate })
        .items.map(mapCalendarItem);
    },
    queryCalendarDetailed(options) {
      return mapQueryCalendarResponse(
        clients.queries.queryCalendar(buildQueryCalendarRequest(options)),
      );
    },
    searchDocuments(query, limit) {
      return [
        ...clients.queries.searchDocuments({
          allowEmptyQuery: false,
          ...(limit !== undefined
            ? { limit: toOptionalUint32(limit, "limit") }
            : {}),
          query,
        }).localIds,
      ];
    },
    searchDocumentsDetailed(options) {
      return mapSearchDocumentsResponse(
        clients.queries.searchDocuments(buildSearchDocumentsRequest(options)),
      );
    },
  };
}

export function createAsyncQueryProtoMethods(
  clients: AsyncEngineProtoClients,
): AsyncQueryProtoMethods {
  return {
    ...createAsyncDocumentDigestMethods(clients),
    ...createAsyncDocumentSummaryMethods(clients),
    ...createAsyncPendingQueueProtoMethods(clients),
    async listItemWindow(input) {
      return mapListItemWindowResponse(
        await clients.queries.listItemWindow(buildListItemWindowRequest(input)),
      );
    },
    async listAllDocuments(options) {
      return mapListAllDocumentsResponse(
        await clients.queries.listAllDocuments(
          buildListAllDocumentsRequest(options),
        ),
      );
    },
    async listCalendarSources(options) {
      return mapListCalendarSourcesResponse(
        await clients.queries.listCalendarSources(
          buildListCalendarSourcesRequest(options),
        ),
      );
    },
    async listContactIdentityCandidates(options) {
      const res = await clients.queries.listContactIdentityCandidates(
        buildListContactIdentityCandidatesRequest(options),
      );
      return res.candidates.map(mapIdentityCandidate);
    },
    async listContacts(containerId, limit) {
      const res = await clients.queries.listContacts({
        ...(containerId !== undefined ? { containerId } : {}),
        ...(limit !== undefined
          ? { limit: toOptionalUint32(limit, "limit") }
          : {}),
      });
      return res.contacts.map(mapContactSummary);
    },
    async listDocumentFinalVoidUpdateIds(documentId) {
      const res = await clients.queries.listDocumentFinalVoidUpdateIds({
        documentId,
      });
      return [...res.updateIds];
    },
    async queryCalendar(startDate, endDate) {
      const res = await clients.queries.queryCalendar({ endDate, startDate });
      return res.items.map(mapCalendarItem);
    },
    async queryCalendarDetailed(options) {
      return mapQueryCalendarResponse(
        await clients.queries.queryCalendar(buildQueryCalendarRequest(options)),
      );
    },
    async searchDocuments(query, limit) {
      const res = await clients.queries.searchDocuments({
        allowEmptyQuery: false,
        ...(limit !== undefined
          ? { limit: toOptionalUint32(limit, "limit") }
          : {}),
        query,
      });
      return [...res.localIds];
    },
    async searchDocumentsDetailed(options) {
      return mapSearchDocumentsResponse(
        await clients.queries.searchDocuments(
          buildSearchDocumentsRequest(options),
        ),
      );
    },
  };
}
