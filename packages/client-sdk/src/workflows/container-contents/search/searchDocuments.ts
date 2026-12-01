import { ensureContainerTables } from "../../../data/persistence/container-contents/containerPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { DOCUMENT_SEARCH_CONTENT_TABLE } from "../../../data/sqlite/schema/documentSearchSchema";
import type { ExecSql, SqlRow } from "../../../data/sqlite/sqlSchema";
import { ensureDocumentSearchSchema } from "../../documents";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import { mapContainerContentsDocumentSyncStateRow } from "../documentQueries/rows";
import { getContainerContentsDocumentPendingStateCtes } from "../documentQueries/sql";
import {
  buildHybridMatchesCte,
  buildOrderBySql,
  buildScopeCandidatesSql,
  countUnhydratedDocumentsInScope,
  DOCUMENT_SEARCH_FTS_INDEX,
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

function readString(row: SqlRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function readNullableString(row: SqlRow, key: string): string | null {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(row: SqlRow | undefined, key: string): number {
  const value = row?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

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
  const title = readString(row, "title");
  return {
    containerId: readString(row, "container_id"),
    documentId: readNullableString(row, "document_id"),
    documentKind: readString(row, "document_kind"),
    icon: readNullableString(row, "icon"),
    linkedContainerCount: Math.max(
      1,
      readNumber(row, "linked_container_count"),
    ),
    localId: readString(row, "local_id"),
    matchSource: readNumber(row, "match_tier") === 0 ? "word" : "trigram",
    snippet: buildDocumentSearchSnippet({
      attachmentText: readString(row, "attachment_text"),
      bodyText: readString(row, "body_text"),
      structuredText: readString(row, "structured_text"),
      terms: highlightTerms,
    }),
    syncState: mapContainerContentsDocumentSyncStateRow(row),
    title,
    titleSegments: highlightSearchText(title, highlightTerms),
    updatedAt: readString(row, "updated_at"),
  };
}

function matchesAllFoldedShortTerms(
  row: SqlRow,
  foldedShortTerms: ReadonlyArray<string>,
): boolean {
  if (readNumber(row, "match_tier") === 0) {
    return true;
  }
  const haystack = foldSearchText(
    `${readString(row, "title")} ${readString(row, "structured_text")} ${readString(row, "attachment_text")} ${readString(row, "body_text")}`,
  );
  return foldedShortTerms.every((term) => haystack.includes(term));
}

function buildMatchedDocumentSelectSql(
  sourceCte: "matched_documents" | "paged_matches",
  includeTotalCount = false,
): string {
  const totalCountColumn = includeTotalCount
    ? ",\n    (SELECT COUNT(*) FROM matched_documents) AS total_count"
    : "";
  return `
  SELECT
    m.local_id AS local_id,
    m.document_id AS document_id,
    m.container_id AS container_id,
    m.linked_container_count AS linked_container_count,
    m.document_kind AS document_kind,
    m.icon AS icon,
    m.title AS title,
    m.updated_at AS updated_at,
    sc.structured_text AS structured_text,
    sc.attachment_text AS attachment_text,
    sc.body_text AS body_text,
    m.match_tier AS match_tier,
    m.rank_score AS rank_score${totalCountColumn},
    COALESCE(document_updates.pending_update_count, 0) AS pending_update_count,
    COALESCE(document_attachments.pending_attachment_count, 0) AS pending_attachment_count,
    COALESCE(document_attachments.pending_attachment_bytes, 0) AS pending_attachment_bytes,
    NULL AS sync_last_error
  FROM ${sourceCte} m
  INNER JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" sc
    ON sc.search_rowid = m.search_rowid
  LEFT JOIN document_pending_update_counts document_updates
    ON document_updates.local_id = m.local_id
  LEFT JOIN document_pending_attachment_counts document_attachments
    ON document_attachments.local_id = m.local_id
`;
}

const MATCHED_DOCUMENT_SELECT_SQL =
  buildMatchedDocumentSelectSql("matched_documents");
const PAGED_MATCHED_DOCUMENT_SELECT_SQL = buildMatchedDocumentSelectSql(
  "paged_matches",
  true,
);

async function queryPagedMatchedRows(params: {
  readonly execSql: ExecSql;
  readonly foldedShortTerms: ReadonlyArray<string>;
  readonly limit: number;
  readonly offset: number;
  readonly sharedBind: ReadonlyArray<string | number>;
  readonly sharedCtes: string;
  readonly sort: DocumentSearchSort;
}): Promise<{ readonly pageRows: SqlRow[]; readonly totalCount: number }> {
  const { execSql, foldedShortTerms, limit, offset, sharedBind, sharedCtes } =
    params;
  const orderBySql = buildOrderBySql(params.sort);

  // When a query combines 1-2 char short terms with >=3 char trigram terms,
  // filter matched candidates in JS with Unicode diacritic/case folding (since
  // SQLite LOWER() only folds ASCII A-Z), then fetch pending-state joins only
  // for the final paginated slice.
  if (foldedShortTerms.length > 0) {
    const candidateRows = await execSql(
      `${sharedCtes}
       SELECT
         m.local_id AS local_id,
         m.match_tier AS match_tier,
         m.title AS title,
         sc.structured_text AS structured_text,
         sc.attachment_text AS attachment_text,
         sc.body_text AS body_text
       FROM matched_documents m
       INNER JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" sc
         ON sc.search_rowid = m.search_rowid
       ORDER BY ${orderBySql}`,
      [...sharedBind],
    );
    const matchingLocalIds = candidateRows
      .filter((row) => matchesAllFoldedShortTerms(row, foldedShortTerms))
      .map((row) => readString(row, "local_id"));
    const totalCount = matchingLocalIds.length;
    if (limit === 0 || offset >= totalCount) {
      return { pageRows: [], totalCount };
    }
    const pageLocalIds = matchingLocalIds.slice(offset, offset + limit);
    const idPlaceholders = pageLocalIds.map(() => "?").join(", ");
    const pageRows = await execSql(
      `${sharedCtes},
       ${getContainerContentsDocumentPendingStateCtes()}
       ${MATCHED_DOCUMENT_SELECT_SQL}
       WHERE m.local_id IN (${idPlaceholders})
       ORDER BY ${orderBySql}`,
      [...sharedBind, ...pageLocalIds],
    );
    return { pageRows, totalCount };
  }

  if (limit === 0) {
    const countRows = await execSql(
      `${sharedCtes}
       SELECT COUNT(*) AS total_count FROM matched_documents`,
      [...sharedBind],
    );
    return {
      pageRows: [],
      totalCount: readNumber(countRows[0], "total_count"),
    };
  }

  // Compute total_count via a scalar subquery in the same statement as the
  // top-N page slice so SQLite keeps bounded top-N sorting without buffering
  // every matched body_text row, while concurrent indexing still cannot
  // mismatch page rows and totalCount. Only an empty page with offset > 0
  // falls back to a standalone COUNT(*).
  const pageRows = await execSql(
    `${sharedCtes},
     paged_matches AS (
       SELECT m.*
       FROM matched_documents m
       ORDER BY ${orderBySql}
       LIMIT ? OFFSET ?
     ),
     ${getContainerContentsDocumentPendingStateCtes()}
     ${PAGED_MATCHED_DOCUMENT_SELECT_SQL}
     ORDER BY ${orderBySql}`,
    [...sharedBind, limit, offset],
  );
  if (pageRows.length > 0) {
    return {
      pageRows,
      totalCount: readNumber(pageRows[0], "total_count"),
    };
  }
  if (offset === 0) {
    return { pageRows: [], totalCount: 0 };
  }

  const countRows = await execSql(
    `${sharedCtes}
     SELECT COUNT(*) AS total_count FROM matched_documents`,
    [...sharedBind],
  );
  return {
    pageRows: [],
    totalCount: readNumber(countRows[0], "total_count"),
  };
}

/**
 * Search hydrated local Loro documents using the encrypted hybrid SQLite FTS5
 * index (`unicode61` word/prefix matches ranked ahead of `trigram` mid-token
 * substring matches), scoped either globally across accessible folders or to a
 * single container (and optionally its subfolders).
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

  await ensureContainerTables(execSql);
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureDocumentSearchSchema(execSql);

  const documentKinds = Array.from(new Set(input.documentKinds ?? []));
  const visibility = {
    currentOrganizationId: input.currentOrganizationId,
    visibleForeignSystemContainerNames:
      input.visibleForeignSystemContainerNames,
    visibleSystemSlots: input.visibleSystemSlots,
  };
  const parsed = parseHybridSearchQuery(input.query);
  const unhydratedDocumentCount = await countUnhydratedDocumentsInScope(
    execSql,
    input.scope,
    documentKinds,
    visibility,
  );
  if (parsed.isEmpty) {
    return { rows: [], totalCount: 0, unhydratedDocumentCount };
  }

  const candidates = buildScopeCandidatesSql(
    input.scope,
    documentKinds,
    visibility,
  );
  const matches = buildHybridMatchesCte(parsed, DOCUMENT_SEARCH_FTS_INDEX);
  const sharedCtes = `
    WITH RECURSIVE
      ${candidates.ctesSql},
      ${matches.cteSql},
      matched_documents AS NOT MATERIALIZED (
        SELECT
          d.local_id AS local_id,
          d.document_id AS document_id,
          sd.container_id AS container_id,
          sd.linked_container_count AS linked_container_count,
          d.document_kind AS document_kind,
          d.icon AS icon,
          d.title AS title,
          d.updated_at AS updated_at,
          sc.search_rowid AS search_rowid,
          hm.match_tier AS match_tier,
          hm.rank_score AS rank_score
        FROM hybrid_matches hm
        INNER JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" sc ON sc.search_rowid = hm.search_rowid
        INNER JOIN scoped_documents sd ON sd.local_id = sc.local_id
        INNER JOIN document_projection d ON d.local_id = sd.local_id
        WHERE ${hydratedProjectionSql("d.local_id", "documents")}
      )
  `;
  const foldedShortTerms =
    parsed.trigramMatchExpr !== null
      ? parsed.shortTerms.map((term) => foldSearchText(term))
      : [];

  const { pageRows, totalCount } = await queryPagedMatchedRows({
    execSql,
    foldedShortTerms,
    limit: normalizeLimit(input.limit),
    offset: normalizeOffset(input.offset),
    sharedBind: [...candidates.bind, ...matches.bind],
    sharedCtes,
    sort: normalizeSort(input.sort),
  });

  return {
    rows: pageRows.map((row) => mapSearchResultRow(row, parsed.highlightTerms)),
    totalCount,
    unhydratedDocumentCount,
  };
}
