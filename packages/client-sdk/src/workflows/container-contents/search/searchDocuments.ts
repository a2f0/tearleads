import { ensureContainerTables } from "../../../data/persistence/container-contents/containerPersistence";
import { syncContainerSearchIndex } from "../../../data/persistence/container-contents/containerSearchIndexPersistence";
import { readDocumentListAvatar } from "../../../data/persistence/container-contents/documentAvatarColumn";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  readRowNonEmptyString,
  readRowNumber,
  readRowString,
} from "../../../data/sqlite/rows/sqlRowReaders";
import { localIntentTables } from "../../../data/sqlite/schema";
import { DOCUMENT_SEARCH_CONTENT_TABLE } from "../../../data/sqlite/schema/documentSearchSchema";
import {
  type ExecSql,
  ensureSqlTables,
  type SqlRow,
} from "../../../data/sqlite/sqlSchema";
import { ensureDocumentSearchSchema } from "../../documents";
import {
  mapContainerContentsContainerSyncStateRow,
  mapContainerContentsDocumentSyncStateRow,
} from "../documentQueries/rows";
import {
  buildMatchedItemsDetailSelectSql,
  buildOrderBySql,
  buildPendingStateCtesSql,
  buildScopeCandidatesSql,
  buildSharedSearchCtes,
  countUnhydratedDocumentsInScope,
} from "./searchDocumentsSql";
import { parseHybridSearchQuery } from "./searchQueryParser";
import {
  buildDocumentSearchSnippet,
  foldSearchText,
  highlightSearchText,
} from "./searchSnippets";
import type {
  DocumentSearchInput,
  DocumentSearchResult,
  DocumentSearchResultRow,
  DocumentSearchSort,
} from "./searchTypes";

const DEFAULT_SEARCH_LIMIT = 50;
const MAX_SEARCH_LIMIT = 200;
const DEFAULT_SEARCH_SORT: DocumentSearchSort = {
  direction: "asc",
  key: "relevance",
};

function normalizeLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_SEARCH_LIMIT;
  }
  return Math.min(MAX_SEARCH_LIMIT, Math.max(0, Math.floor(value)));
}

function normalizeOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

function normalizeSort(
  sort: DocumentSearchSort | undefined,
): DocumentSearchSort {
  if (!sort) {
    return DEFAULT_SEARCH_SORT;
  }
  if (
    (sort.direction !== "asc" && sort.direction !== "desc") ||
    (sort.key !== "relevance" &&
      sort.key !== "modified" &&
      sort.key !== "name" &&
      sort.key !== "type")
  ) {
    return DEFAULT_SEARCH_SORT;
  }
  return sort;
}

function mapSearchResultRow(
  row: SqlRow,
  highlightTerms: ReadonlyArray<string>,
): DocumentSearchResultRow {
  const title = readRowString(row, "title");
  const matchSource =
    readRowNumber(row, "match_tier") === 0 ? "word" : "trigram";
  if (readRowString(row, "item_kind") === "container") {
    return {
      icon: readRowNonEmptyString(row, "icon"),
      id: readRowString(row, "item_id"),
      itemKind: "container",
      matchSource,
      parentId: readRowNonEmptyString(row, "container_id"),
      syncState: mapContainerContentsContainerSyncStateRow(row),
      title,
      titleSegments: highlightSearchText(title, highlightTerms),
      updatedAt: readRowString(row, "updated_at"),
    };
  }

  const avatar = readDocumentListAvatar(row);
  return {
    ...(avatar ? { avatar } : {}),
    containerId: readRowString(row, "container_id"),
    documentId: readRowNonEmptyString(row, "document_id"),
    documentKind: readRowString(row, "document_kind"),
    icon: readRowNonEmptyString(row, "icon"),
    itemKind: "document",
    linkedContainerCount: Math.max(
      1,
      readRowNumber(row, "linked_container_count"),
    ),
    localId: readRowString(row, "item_id"),
    matchSource,
    snippet: buildDocumentSearchSnippet({
      attachmentText: readRowString(row, "attachment_text"),
      bodyText: readRowString(row, "body_text"),
      structuredText: readRowString(row, "structured_text"),
      terms: highlightTerms,
    }),
    syncState: mapContainerContentsDocumentSyncStateRow(row),
    title,
    titleSegments: highlightSearchText(title, highlightTerms),
    updatedAt: readRowString(row, "updated_at"),
  };
}

function matchesAllFoldedShortTerms(
  row: SqlRow,
  foldedShortTerms: ReadonlyArray<string>,
): boolean {
  if (readRowNumber(row, "match_tier") === 0) {
    return true;
  }
  const raw =
    readRowString(row, "item_kind") === "container"
      ? readRowString(row, "title")
      : `${readRowString(row, "title")} ${readRowString(row, "structured_text")} ${readRowString(row, "attachment_text")} ${readRowString(row, "body_text")}`;
  const haystack = foldSearchText(raw);
  return foldedShortTerms.every((term) => haystack.includes(term));
}

async function queryFoldedShortTermPage(params: {
  readonly execSql: ExecSql;
  readonly foldedShortTerms: ReadonlyArray<string>;
  readonly limit: number;
  readonly offset: number;
  readonly orderBySql: string;
  readonly sharedBind: ReadonlyArray<string | number>;
  readonly sharedCtes: string;
}): Promise<{ readonly pageRows: SqlRow[]; readonly totalCount: number }> {
  const {
    execSql,
    foldedShortTerms,
    limit,
    offset,
    orderBySql,
    sharedBind,
    sharedCtes,
  } = params;
  const candidateRows = await execSql(
    `${sharedCtes}
     SELECT
       m.item_kind AS item_kind,
       m.item_id AS item_id,
       m.match_tier AS match_tier,
       m.title AS title,
       COALESCE(sc.structured_text, '') AS structured_text,
       COALESCE(sc.attachment_text, '') AS attachment_text,
       COALESCE(sc.body_text, '') AS body_text
     FROM matched_items m
     LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" sc
       ON m.item_kind = 'document' AND sc.search_rowid = m.search_rowid
     ORDER BY ${orderBySql}`,
    [...sharedBind],
  );
  const matchingItems = candidateRows
    .filter((row) => matchesAllFoldedShortTerms(row, foldedShortTerms))
    .map((row) => ({
      id: readRowString(row, "item_id"),
      kind:
        readRowString(row, "item_kind") === "container"
          ? ("container" as const)
          : ("document" as const),
    }));
  const totalCount = matchingItems.length;
  if (limit === 0 || offset >= totalCount) {
    return { pageRows: [], totalCount };
  }
  const pageSlice = matchingItems.slice(offset, offset + limit);
  const pageDocumentIds = pageSlice
    .filter((item) => item.kind === "document")
    .map((item) => item.id);
  const pageContainerIds = pageSlice
    .filter((item) => item.kind === "container")
    .map((item) => item.id);
  const pageHasDocuments = pageDocumentIds.length > 0;
  const pageHasContainers = pageContainerIds.length > 0;
  const detailSelectSql = buildMatchedItemsDetailSelectSql({
    containerIdFilter: pageContainerIds.map(() => "?").join(", "),
    documentIdFilter: pageDocumentIds.map(() => "?").join(", "),
    includeContainers: pageHasContainers,
    includeDocuments: pageHasDocuments,
    sourceCte: "matched_items",
  });
  const pendingStateCtes = buildPendingStateCtesSql({
    includeContainers: pageHasContainers,
    includeDocuments: pageHasDocuments,
  });
  const pageRows = await execSql(
    `${sharedCtes},
     ${pendingStateCtes}
     ${detailSelectSql}
     ORDER BY ${orderBySql}`,
    [...sharedBind, ...pageDocumentIds, ...pageContainerIds],
  );
  return { pageRows, totalCount };
}

async function queryPagedMatchedRows(params: {
  readonly execSql: ExecSql;
  readonly foldedShortTerms: ReadonlyArray<string>;
  readonly includeContainers: boolean;
  readonly includeDocuments: boolean;
  readonly limit: number;
  readonly matchAll: boolean;
  readonly offset: number;
  readonly sharedBind: ReadonlyArray<string | number>;
  readonly sharedCtes: string;
  readonly sort: DocumentSearchSort;
}): Promise<{ readonly pageRows: SqlRow[]; readonly totalCount: number }> {
  const {
    execSql,
    foldedShortTerms,
    includeContainers,
    includeDocuments,
    limit,
    matchAll,
    offset,
    sharedBind,
    sharedCtes,
  } = params;
  const orderBySql = buildOrderBySql(params.sort);

  // When a query combines 1-2 char short terms with >=3 char trigram terms,
  // filter matched candidates in JS with Unicode diacritic/case folding (since
  // SQLite LOWER() only folds ASCII A-Z), then fetch pending-state joins only
  // for the final paginated slice.
  if (foldedShortTerms.length > 0) {
    return queryFoldedShortTermPage({
      execSql,
      foldedShortTerms,
      limit,
      offset,
      orderBySql,
      sharedBind,
      sharedCtes,
    });
  }

  if (limit === 0) {
    const countRows = await execSql(
      `${sharedCtes}
       SELECT COUNT(*) AS total_count FROM matched_items`,
      [...sharedBind],
    );
    return {
      pageRows: [],
      totalCount: readRowNumber(countRows[0], "total_count"),
    };
  }

  // Compute total_count once in a materialized CTE in the same statement as the
  // top-N page slice so SQLite keeps bounded top-N sorting without buffering
  // every matched body_text row or recounting matched_items per UNION branch,
  // while concurrent indexing still cannot mismatch page rows and totalCount.
  // Only an empty page with offset > 0 falls back to a standalone COUNT(*).
  const pagedDetailSelectSql = buildMatchedItemsDetailSelectSql({
    includeContainers,
    includeDocuments,
    includeTotalCount: true,
    matchAll,
    sourceCte: "paged_matches",
  });
  const pendingStateCtes = buildPendingStateCtesSql({
    includeContainers,
    includeDocuments,
  });
  const pageRows = await execSql(
    `${sharedCtes},
     matched_total AS MATERIALIZED (
       SELECT COUNT(*) AS total_count FROM matched_items
     ),
     paged_matches AS MATERIALIZED (
       SELECT m.*
       FROM matched_items m
       ORDER BY ${orderBySql}
       LIMIT ? OFFSET ?
     ),
     ${pendingStateCtes}
     ${pagedDetailSelectSql}
     ORDER BY ${orderBySql}`,
    [...sharedBind, limit, offset],
  );
  if (pageRows.length > 0) {
    return {
      pageRows,
      totalCount: readRowNumber(pageRows[0], "total_count"),
    };
  }
  if (offset === 0) {
    return { pageRows: [], totalCount: 0 };
  }

  const countRows = await execSql(
    `${sharedCtes}
     SELECT COUNT(*) AS total_count FROM matched_items`,
    [...sharedBind],
  );
  return {
    pageRows: [],
    totalCount: readRowNumber(countRows[0], "total_count"),
  };
}

async function prepareSearchSchemas(
  execSql: ExecSql,
  options: {
    readonly includeContainers: boolean;
    readonly includeDocuments: boolean;
    readonly matchAll: boolean;
  },
): Promise<void> {
  await ensureContainerTables(execSql);
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureSqlTables(execSql, localIntentTables);
  if (options.includeDocuments) {
    await ensureDocumentSearchSchema(execSql);
  }
  if (options.includeContainers && !options.matchAll) {
    await syncContainerSearchIndex(execSql, { fresh: true });
  }
}

/**
 * Search hydrated local Loro documents and visible containers (folders) using
 * the encrypted hybrid SQLite FTS5 indexes (`unicode61` word/prefix matches
 * ranked ahead of `trigram` mid-token substring matches), scoped either
 * globally across accessible folders or to a single container (and optionally
 * its subfolders, excluding the currently scoped container itself).
 */
export async function searchLocalDocuments(
  input: DocumentSearchInput & {
    readonly execSql?: ExecSql | null | undefined;
  },
): Promise<DocumentSearchResult> {
  const { execSql } = input;
  if (!execSql) {
    return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
  }

  const documentKinds = Array.from(new Set(input.documentKinds ?? []));
  const requestedItemKinds = input.itemKinds ? new Set(input.itemKinds) : null;
  const includeDocuments = requestedItemKinds
    ? requestedItemKinds.has("document")
    : true;
  const includeContainers = requestedItemKinds
    ? requestedItemKinds.has("container")
    : documentKinds.length === 0;

  if (!includeDocuments && !includeContainers) {
    return { rows: [], totalCount: 0, unhydratedDocumentCount: 0 };
  }

  const isBlankQuery = input.query.trim().length === 0;
  const matchAll = isBlankQuery && input.allowEmptyQuery === true;

  await prepareSearchSchemas(execSql, {
    includeContainers,
    includeDocuments,
    matchAll,
  });

  const visibility = {
    currentOrganizationId: input.currentOrganizationId,
    visibleForeignSystemContainerNames:
      input.visibleForeignSystemContainerNames,
    visibleSystemSlots: input.visibleSystemSlots,
  };
  const parsed = matchAll ? null : parseHybridSearchQuery(input.query);
  const unhydratedDocumentCount = includeDocuments
    ? await countUnhydratedDocumentsInScope(
        execSql,
        input.scope,
        documentKinds,
        visibility,
      )
    : 0;
  if (parsed?.isEmpty) {
    return { rows: [], totalCount: 0, unhydratedDocumentCount };
  }

  const candidates = buildScopeCandidatesSql(
    input.scope,
    documentKinds,
    visibility,
    { includeContainers, includeDocuments },
  );
  const shared =
    parsed === null
      ? buildSharedSearchCtes({
          candidates,
          includeContainers,
          includeDocuments,
          matchAll: true,
        })
      : buildSharedSearchCtes({
          candidates,
          includeContainers,
          includeDocuments,
          matchAll: false,
          parsed,
        });
  const foldedShortTerms =
    parsed?.trigramMatchExpr != null
      ? parsed.shortTerms.map((term) => foldSearchText(term))
      : [];

  const { pageRows, totalCount } = await queryPagedMatchedRows({
    execSql,
    foldedShortTerms,
    includeContainers,
    includeDocuments,
    limit: normalizeLimit(input.limit),
    matchAll,
    offset: normalizeOffset(input.offset),
    sharedBind: shared.bind,
    sharedCtes: shared.ctesSql,
    sort: normalizeSort(input.sort),
  });

  const highlightTerms = parsed?.highlightTerms ?? [];
  return {
    rows: pageRows.map((row) => mapSearchResultRow(row, highlightTerms)),
    totalCount,
    unhydratedDocumentCount,
  };
}
