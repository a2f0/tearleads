import { toOptionalBigInt, toOptionalUint32 } from "./engineProtoBackupMethods";
import { mapDocumentSummary } from "./engineProtoDocumentShared";
import { encodeStringListFilter } from "./engineProtoQueryListMappers";
import type {
  EngineCalendarSourceSummary,
  EngineDigestDocumentsOptions,
  EngineDocumentFolderDigests,
  EngineDocumentShardDigest,
  EngineListAllDocumentsOptions,
  EngineListAllDocumentsResult,
  EngineListAllDocumentsSort,
  EngineListCalendarSourcesInput,
  EngineListCalendarSourcesResult,
  EngineQueryCalendarDetailedInput,
  EngineQueryCalendarDetailedResult,
  EngineQueryScopeInput,
  EngineSearchDocumentsDetailedInput,
  EngineSearchDocumentsDetailedResult,
  EngineSearchResultItem,
} from "./engineQueryTypes";
import type { EngineWasmCalendarItem } from "./engineWasmTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import {
  type CalendarItem,
  type CalendarSourceSummary,
  type DigestDocumentFoldersResponse,
  type DigestDocumentsResponse,
  type ListAllDocumentsResponse,
  ListAllDocumentsSort,
  type ListCalendarSourcesResponse,
  type QueryCalendarResponse,
  QueryScopeKind,
  type SearchDocumentsResponse,
  SearchItemKind,
  type SearchResultItem,
  SearchSortDirection,
  SearchSortKey,
} from "./generated/tearleads/engine/v1/queries_pb";
import { TearleadsCoreError } from "./rpc";

function encodeListAllSort(
  sort?: EngineListAllDocumentsSort,
): ListAllDocumentsSort {
  switch (sort) {
    case undefined:
    case "updated_desc":
    case "modified_desc":
      return ListAllDocumentsSort.UPDATED_DESC;
    case "updated_asc":
    case "modified_asc":
      return ListAllDocumentsSort.UPDATED_ASC;
    case "title_asc":
    case "name_asc":
      return ListAllDocumentsSort.TITLE_ASC;
    case "title_desc":
    case "name_desc":
      return ListAllDocumentsSort.TITLE_DESC;
    case "kind_asc":
    case "type_asc":
      return ListAllDocumentsSort.KIND_ASC;
    default:
      throw new TearleadsCoreError(
        ErrorCode.INVALID_ARGUMENT,
        `unsupported document sort '${String(sort)}'`,
      );
  }
}

export function buildListAllDocumentsRequest(
  options?: EngineListAllDocumentsOptions,
) {
  return {
    ...(options?.containerId !== undefined
      ? { containerId: options.containerId }
      : {}),
    ...(options?.documentKind !== undefined
      ? { documentKind: options.documentKind }
      : {}),
    ...(options?.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
    ...(options?.offset !== undefined
      ? { offset: toOptionalBigInt(options.offset, "offset", true) }
      : {}),
    ...(options?.organizationId !== undefined
      ? { organizationId: options.organizationId }
      : {}),
    ...(options?.shards !== undefined
      ? { shards: { values: [...options.shards] } }
      : {}),
    requireHydrated: options?.requireHydrated === true,
    sort: encodeListAllSort(options?.sort),
  };
}

export function mapListAllDocumentsResponse(
  res: ListAllDocumentsResponse,
): EngineListAllDocumentsResult {
  return {
    documents: res.documents.map(mapDocumentSummary),
    totalCount: Number(res.totalCount),
  };
}

export function buildDigestDocumentsRequest(
  options?: EngineDigestDocumentsOptions,
) {
  return {
    ...(options?.containerId !== undefined
      ? { containerId: options.containerId }
      : {}),
    ...(options?.documentKind !== undefined
      ? { documentKind: options.documentKind }
      : {}),
  };
}

export function mapDigestDocumentsResponse(
  res: DigestDocumentsResponse,
): EngineDocumentShardDigest[] {
  return res.shards.map((digest) => ({
    content: digest.content,
    documentCount: Number(digest.documentCount),
    shard: digest.shard,
  }));
}

export function mapDigestDocumentFoldersResponse(
  res: DigestDocumentFoldersResponse,
): EngineDocumentFolderDigests {
  return {
    containerDigest: res.containerDigest,
    folders: res.folders.map((digest) => ({
      containerId: digest.containerId ?? null,
      content: digest.content,
      documentCount: Number(digest.documentCount),
      identities: digest.identities,
      sync: digest.sync,
      members: digest.members,
    })),
  };
}

function encodeScopeKind(kind?: "global" | "folder"): QueryScopeKind {
  if (kind === undefined) return QueryScopeKind.UNSPECIFIED;
  if (kind === "global") return QueryScopeKind.GLOBAL;
  if (kind === "folder") return QueryScopeKind.FOLDER;
  throw new TearleadsCoreError(
    ErrorCode.INVALID_ARGUMENT,
    `unsupported query scope kind '${String(kind)}'`,
  );
}

function resolveScopeFields(input: EngineQueryScopeInput) {
  const scopeObj =
    typeof input.scope === "object" && input.scope !== null
      ? input.scope
      : undefined;
  const scopeOrg =
    scopeObj?.organizationId !== null ? scopeObj?.organizationId : undefined;
  return {
    containerId: scopeObj?.containerId ?? input.containerId,
    includeSubfolders: scopeObj?.includeSubfolders ?? input.includeSubfolders,
    includeTrash: scopeObj?.includeTrash ?? input.includeTrash,
    organizationId:
      scopeOrg ?? input.organizationId ?? input.currentOrganizationId,
    rawKind: typeof input.scope === "string" ? input.scope : scopeObj?.kind,
    trashIds: scopeObj?.trashContainerIds ?? input.trashContainerIds,
    visibleSlots: input.visibleSystemSlots,
  };
}

function buildQueryScopeFilter(input?: EngineQueryScopeInput) {
  if (!input) return undefined;
  const f = resolveScopeFields(input);
  const hasAny =
    f.rawKind !== undefined ||
    f.containerId !== undefined ||
    f.includeSubfolders !== undefined ||
    f.includeTrash !== undefined ||
    f.trashIds !== undefined ||
    f.organizationId !== undefined ||
    f.visibleSlots !== undefined;
  if (!hasAny) return undefined;
  return {
    ...(f.containerId !== undefined ? { containerId: f.containerId } : {}),
    ...(f.includeSubfolders !== undefined
      ? { includeSubfolders: f.includeSubfolders }
      : {}),
    includeTrash: f.includeTrash === true,
    kind: encodeScopeKind(f.rawKind),
    ...(f.organizationId !== undefined
      ? { organizationId: f.organizationId }
      : {}),
    ...(f.trashIds !== undefined
      ? { trashContainerIds: { values: [...f.trashIds] } }
      : {}),
    ...(f.visibleSlots !== undefined
      ? { visibleSystemSlots: { values: [...f.visibleSlots] } }
      : {}),
  };
}

function encodeSearchItemKinds(
  kinds?: ReadonlyArray<"container" | "document">,
) {
  if (kinds === undefined) return undefined;
  return {
    values: kinds.map((k) => {
      if (k === "document") return SearchItemKind.DOCUMENT;
      if (k === "container") return SearchItemKind.CONTAINER;
      throw new TearleadsCoreError(
        ErrorCode.INVALID_ARGUMENT,
        `unsupported search itemKind '${String(k)}'`,
      );
    }),
  };
}

function encodeSearchSortKey(
  key: "relevance" | "modified" | "name" | "type",
): SearchSortKey {
  switch (key) {
    case "relevance":
      return SearchSortKey.RELEVANCE;
    case "modified":
      return SearchSortKey.MODIFIED;
    case "name":
      return SearchSortKey.NAME;
    case "type":
      return SearchSortKey.TYPE;
    default:
      throw new TearleadsCoreError(
        ErrorCode.INVALID_ARGUMENT,
        `unsupported search sort key '${String(key)}'`,
      );
  }
}

function encodeSearchSortOption(
  sort?: EngineSearchDocumentsDetailedInput["sort"],
) {
  if (sort === undefined) return undefined;
  if (typeof sort === "string") {
    return {
      direction: SearchSortDirection.UNSPECIFIED,
      key: encodeSearchSortKey(sort),
    };
  }
  const direction =
    sort.direction === "asc"
      ? SearchSortDirection.ASC
      : sort.direction === "desc"
        ? SearchSortDirection.DESC
        : null;
  if (direction === null) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `unsupported search sort direction '${String(sort.direction)}'`,
    );
  }
  return { direction, key: encodeSearchSortKey(sort.key) };
}

export function buildSearchDocumentsRequest(
  options: EngineSearchDocumentsDetailedInput,
) {
  const scope = buildQueryScopeFilter(options);
  const documentKinds = encodeStringListFilter(options.documentKinds);
  const itemKinds = encodeSearchItemKinds(options.itemKinds);
  const sort = encodeSearchSortOption(options.sort);
  return {
    allowEmptyQuery: options.allowEmptyQuery === true,
    ...(documentKinds !== undefined ? { documentKinds } : {}),
    ...(itemKinds !== undefined ? { itemKinds } : {}),
    ...(options.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
    ...(options.offset !== undefined
      ? { offset: toOptionalBigInt(options.offset, "offset", true) }
      : {}),
    query: options.query,
    ...(scope !== undefined ? { scope } : {}),
    ...(sort !== undefined ? { sort } : {}),
  };
}

function mapSearchResultItem(entry: SearchResultItem): EngineSearchResultItem {
  switch (entry.item.case) {
    case "document":
      return {
        ...mapDocumentSummary(entry.item.value),
        itemKind: "document",
      };
    case "container": {
      const c = entry.item.value;
      return {
        icon: c.icon ?? null,
        id: c.id,
        itemKind: "container",
        organizationId: c.organizationId,
        parentId: c.parentId ?? null,
        title: c.title,
        updatedAt: c.updatedAt,
      };
    }
    default:
      throw new Error("EngineQueryService/SearchDocuments missing item oneof");
  }
}

export function mapSearchDocumentsResponse(
  res: SearchDocumentsResponse,
): EngineSearchDocumentsDetailedResult {
  return {
    items: res.items.map(mapSearchResultItem),
    localIds: [...res.localIds],
    totalCount: Number(res.totalCount),
    unhydratedDocumentCount: Number(res.unhydratedDocumentCount),
  };
}

export function buildQueryCalendarRequest(
  options: EngineQueryCalendarDetailedInput,
) {
  const scope = buildQueryScopeFilter(options);
  const documentKinds = encodeStringListFilter(options.documentKinds);
  const categories = encodeStringListFilter(options.categories);
  const sourceLocalIds = encodeStringListFilter(options.sourceLocalIds);
  const excludedSourceLocalIds = encodeStringListFilter(
    options.excludedSourceLocalIds,
  );
  return {
    ...(categories !== undefined ? { categories } : {}),
    ...(documentKinds !== undefined ? { documentKinds } : {}),
    endDate: options.endDate,
    ...(excludedSourceLocalIds !== undefined ? { excludedSourceLocalIds } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(sourceLocalIds !== undefined ? { sourceLocalIds } : {}),
    startDate: options.startDate,
  };
}

export function buildListCalendarSourcesRequest(
  options?: EngineListCalendarSourcesInput,
) {
  const scope = buildQueryScopeFilter(options);
  const documentKinds = encodeStringListFilter(options?.documentKinds);
  return {
    ...(documentKinds !== undefined ? { documentKinds } : {}),
    ...(scope !== undefined ? { scope } : {}),
  };
}

export function mapCalendarItem(item: CalendarItem): EngineWasmCalendarItem {
  return {
    allDay: item.allDay,
    calendarColor: item.calendarColor ?? null,
    canWrite: item.canWrite,
    category: item.category,
    containerId: item.containerId ?? null,
    documentId: item.documentId ?? null,
    documentKind: item.documentKind ?? null,
    documentTitle: item.documentTitle ?? null,
    endDate: item.endDate,
    endTime: item.endTime ?? null,
    exdates: [...item.exdates],
    itemKey: item.itemKey,
    localId: item.localId,
    location: item.location,
    notes: item.notes,
    repeat: item.repeat,
    repeatInterval: Number(item.repeatInterval),
    repeatRule: item.repeatRule ?? null,
    repeatUntil: item.repeatUntil ?? null,
    rowId: item.rowId ?? null,
    startDate: item.startDate,
    startTime: item.startTime ?? null,
    timeZone: item.timeZone ?? null,
    title: item.title,
    updatedAt: item.updatedAt ?? null,
  };
}

function mapCalendarSource(
  s: CalendarSourceSummary,
): EngineCalendarSourceSummary {
  return {
    canWrite: s.canWrite,
    color: s.color ?? null,
    containerId: s.containerId ?? null,
    containerName: s.containerName,
    description: s.description ?? null,
    documentId: s.documentId ?? null,
    linkedContainerCount: Number(s.linkedContainerCount),
    localId: s.localId,
    organizationId: s.organizationId,
    timeZone: s.timeZone ?? null,
    title: s.title,
    updatedAt: s.updatedAt,
  };
}

export function mapQueryCalendarResponse(
  res: QueryCalendarResponse,
): EngineQueryCalendarDetailedResult {
  return {
    items: res.items.map(mapCalendarItem),
    sources: res.sources.map(mapCalendarSource),
    unhydratedDocumentCount: Number(res.unhydratedDocumentCount),
  };
}

export function mapListCalendarSourcesResponse(
  res: ListCalendarSourcesResponse,
): EngineListCalendarSourcesResult {
  return {
    sources: res.sources.map(mapCalendarSource),
    unhydratedDocumentCount: Number(res.unhydratedDocumentCount),
  };
}
