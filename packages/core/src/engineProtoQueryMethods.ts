import type { EngineDomainMethods } from "./engineCommandTypes";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import type {
  AsyncEngineProtoClients,
  EngineProtoClients,
} from "./engineProtoClients";
import { mapDocumentSummary } from "./engineProtoDocumentShared";
import {
  buildListContactIdentityCandidatesRequest,
  mapCompletedDownloadItem,
  mapContactSummary,
  mapIdentityCandidate,
  mapPendingDownloadItem,
  mapPendingWritesResponse,
} from "./engineProtoQueryListMappers";
import {
  buildListAllDocumentsRequest,
  buildListCalendarSourcesRequest,
  buildQueryCalendarRequest,
  buildSearchDocumentsRequest,
  mapCalendarItem,
  mapListAllDocumentsResponse,
  mapListCalendarSourcesResponse,
  mapQueryCalendarResponse,
  mapSearchDocumentsResponse,
} from "./engineProtoQueryMappers";
import type { AsyncifyMethods } from "./transport";

export type EngineProtoQueryMethodKey =
  | "clearDownloadHistory"
  | "dismissLocalSyncNotice"
  | "listAllDocuments"
  | "listCalendarSources"
  | "listContactIdentityCandidates"
  | "listContacts"
  | "listDownloadHistory"
  | "listPendingDownloads"
  | "listPendingWrites"
  | "loadDocumentSummary"
  | "queryCalendar"
  | "queryCalendarDetailed"
  | "searchDocuments"
  | "searchDocumentsDetailed";

type SyncQueryProtoMethods = Pick<
  EngineDomainMethods,
  EngineProtoQueryMethodKey
>;
type AsyncQueryProtoMethods = AsyncifyMethods<SyncQueryProtoMethods>;

export function createQueryProtoMethods(
  clients: EngineProtoClients,
): SyncQueryProtoMethods {
  return {
    clearDownloadHistory() {
      const res = clients.queries.clearDownloadHistory({});
      return { cleared: res.cleared };
    },
    dismissLocalSyncNotice(id) {
      const res = clients.queries.dismissLocalSyncNotice({ id });
      return { dismissed: res.dismissed, id: res.id };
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
          options?.limit !== undefined
            ? { limit: toOptionalUint32(options.limit, "limit") }
            : {},
        ),
      );
    },
    loadDocumentSummary(localId, options) {
      const res = clients.queries.loadDocumentSummary({
        localId,
        requireHydrated: options?.requireHydrated === true,
      });
      return res.document ? mapDocumentSummary(res.document) : null;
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
    async clearDownloadHistory() {
      const res = await clients.queries.clearDownloadHistory({});
      return { cleared: res.cleared };
    },
    async dismissLocalSyncNotice(id) {
      const res = await clients.queries.dismissLocalSyncNotice({ id });
      return { dismissed: res.dismissed, id: res.id };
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
          options?.limit !== undefined
            ? { limit: toOptionalUint32(options.limit, "limit") }
            : {},
        ),
      );
    },
    async loadDocumentSummary(localId, options) {
      const res = await clients.queries.loadDocumentSummary({
        localId,
        requireHydrated: options?.requireHydrated === true,
      });
      return res.document ? mapDocumentSummary(res.document) : null;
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
