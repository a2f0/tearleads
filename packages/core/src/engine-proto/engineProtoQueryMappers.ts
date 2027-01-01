import type {
  EngineCalendarSourceSummary,
  EngineDigestDocumentsOptions,
  EngineDocumentFolderDigest,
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
} from "../engine/engineQueryTypes";
import type { EngineWasmCalendarItem } from "../engine-wasm/engineWasmTypes";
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
} from "../generated/tearleads/engine/v1/queries_pb";
import { toOptionalBigInt, toOptionalUint32 } from "./engineProtoBackupMethods";
import {
  copyOptStringFields,
  createEnumEncoder,
  createOptionalEnumEncoder,
} from "./engineProtoCodec";
import { mapDocumentSummary } from "./engineProtoDocumentShared";
import { encodeStringListFilter } from "./engineProtoQueryListMappers";

const encodeListAllSort = createOptionalEnumEncoder<
  EngineListAllDocumentsSort,
  ListAllDocumentsSort
>("unsupported document sort", ListAllDocumentsSort.UPDATED_DESC, {
  kind_asc: ListAllDocumentsSort.KIND_ASC,
  modified_asc: ListAllDocumentsSort.UPDATED_ASC,
  modified_desc: ListAllDocumentsSort.UPDATED_DESC,
  name_asc: ListAllDocumentsSort.TITLE_ASC,
  name_desc: ListAllDocumentsSort.TITLE_DESC,
  title_asc: ListAllDocumentsSort.TITLE_ASC,
  title_desc: ListAllDocumentsSort.TITLE_DESC,
  type_asc: ListAllDocumentsSort.KIND_ASC,
  updated_asc: ListAllDocumentsSort.UPDATED_ASC,
  updated_desc: ListAllDocumentsSort.UPDATED_DESC,
});

const encodeScopeKind = createOptionalEnumEncoder<
  "global" | "folder",
  QueryScopeKind
>("unsupported query scope kind", QueryScopeKind.UNSPECIFIED, {
  folder: QueryScopeKind.FOLDER,
  global: QueryScopeKind.GLOBAL,
});

const encodeSearchItemKind = createEnumEncoder<
  "container" | "document",
  SearchItemKind
>("unsupported search itemKind", {
  container: SearchItemKind.CONTAINER,
  document: SearchItemKind.DOCUMENT,
});

const encodeSearchSortKey = createEnumEncoder<
  "relevance" | "modified" | "name" | "type",
  SearchSortKey
>("unsupported search sort key", {
  modified: SearchSortKey.MODIFIED,
  name: SearchSortKey.NAME,
  relevance: SearchSortKey.RELEVANCE,
  type: SearchSortKey.TYPE,
});

const encodeSearchSortDirection = createEnumEncoder<
  "asc" | "desc",
  SearchSortDirection
>("unsupported search sort direction", {
  asc: SearchSortDirection.ASC,
  desc: SearchSortDirection.DESC,
});

export function buildListAllDocumentsRequest(
  options?: EngineListAllDocumentsOptions,
) {
  const req: {
    containerId?: string;
    documentKind?: string;
    limit?: number;
    offset?: bigint;
    organizationId?: string;
    requireHydrated: boolean;
    shards?: { values: string[] };
    sort: ListAllDocumentsSort;
  } = {
    requireHydrated: options?.requireHydrated === true,
    sort: encodeListAllSort(options?.sort),
  };
  copyOptStringFields(req, options, [
    "containerId",
    "documentKind",
    "organizationId",
  ]);
  const limit = toOptionalUint32(options?.limit, "limit");
  if (limit !== undefined) req.limit = limit;
  const offset = toOptionalBigInt(options?.offset, "offset", true);
  if (offset !== undefined) req.offset = offset;
  if (options?.shards !== undefined)
    req.shards = { values: [...options.shards] };
  return req;
}

export function mapListAllDocumentsResponse(
  res: ListAllDocumentsResponse,
): EngineListAllDocumentsResult {
  return {
    documents: res.documents.map(mapDocumentSummary),
    shards: mapDigestDocumentsResponse(res),
    totalCount: Number(res.totalCount),
  };
}

export function buildDigestDocumentsRequest(
  options?: EngineDigestDocumentsOptions,
) {
  const req: { containerId?: string; documentKind?: string } = {};
  copyOptStringFields(req, options, ["containerId", "documentKind"]);
  return req;
}

export function mapDigestDocumentsResponse(
  res: Pick<DigestDocumentsResponse, "shards">,
): EngineDocumentShardDigest[] {
  return res.shards.map((digest) => ({
    content: digest.content,
    documentCount: Number(digest.documentCount),
    shard: digest.shard,
  }));
}

export function mapDigestDocumentFoldersResponse(
  res: DigestDocumentFoldersResponse,
): EngineDocumentFolderDigest[] {
  return res.folders.map((digest) => ({
    containerId: digest.containerId ?? null,
    documentCount: Number(digest.documentCount),
    identities: digest.identities,
    members: digest.members,
  }));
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
  return { values: kinds.map(encodeSearchItemKind) };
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
  return {
    direction: encodeSearchSortDirection(sort.direction),
    key: encodeSearchSortKey(sort.key),
  };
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
