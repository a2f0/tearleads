import {
  type DocumentCalendarCategory,
  isDocumentCalendarCategory,
} from "../../../data/documents";
import { ensureContainerTables } from "../../../data/persistence/container-contents/containerPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  DOCUMENT_CALENDAR_INDEX_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
  DOCUMENT_CALENDAR_ITEMS_TABLE,
} from "../../../data/sqlite/schema/documentCalendarSchema";
import type { ExecSql, SqlRow } from "../../../data/sqlite/sqlSchema";
import { ensureDocumentCalendarSchema } from "../../documents";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import {
  buildScopeCandidatesSql,
  countUnhydratedDocumentsInScope,
} from "../search/searchDocumentsSql";
import {
  type ParsedHybridSearchQuery,
  parseHybridSearchQuery,
} from "../search/searchQueryParser";
import {
  buildWindowedSearchSegments,
  foldSearchText,
  highlightSearchText,
} from "../search/searchSnippets";
import type {
  CalendarSearchResultRow,
  SearchCalendarItemsInput,
  SearchCalendarItemsResult,
} from "./calendarTypes";
import { mapCalendarItemRow } from "./queryCalendar";

const DEFAULT_CALENDAR_SEARCH_LIMIT = 100;
const MAX_CALENDAR_SEARCH_LIMIT = 500;

const RELEVANCE_ORDER_BY_SQL =
  "match_tier ASC, rank_score ASC, start_date ASC, title COLLATE NOCASE ASC, local_id ASC, item_key ASC";

function readString(row: SqlRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function readNumber(row: SqlRow | undefined, key: string): number {
  const value = row?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_CALENDAR_SEARCH_LIMIT;
  }
  return Math.min(MAX_CALENDAR_SEARCH_LIMIT, Math.max(0, Math.floor(value)));
}

function normalizeOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.floor(value));
}

function buildCalendarHybridMatchesCte(parsed: ParsedHybridSearchQuery): {
  readonly bind: (string | number)[];
  readonly cteSql: string;
} {
  const cteParts: string[] = [];
  const unionParts: string[] = [];
  const bind: (string | number)[] = [];

  if (parsed.wordMatchExpr !== null) {
    cteParts.push(`
      word_matches AS MATERIALIZED (
        SELECT
          rowid AS calendar_item_rowid,
          0 AS match_tier,
          bm25("${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}", 10.0, 5.0, 2.0) AS rank_score
        FROM "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"
        WHERE "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}" MATCH ?
      )
    `);
    unionParts.push(
      "SELECT calendar_item_rowid, match_tier, rank_score FROM word_matches",
    );
    bind.push(parsed.wordMatchExpr);
  }

  if (parsed.trigramMatchExpr !== null) {
    cteParts.push(`
      trigram_matches AS MATERIALIZED (
        SELECT
          rowid AS calendar_item_rowid,
          1 AS match_tier,
          bm25("${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}", 10.0, 5.0, 2.0) AS rank_score
        FROM "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"
        WHERE "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}" MATCH ?
      )
    `);
    unionParts.push(
      "SELECT calendar_item_rowid, match_tier, rank_score FROM trigram_matches",
    );
    bind.push(parsed.trigramMatchExpr);
  }

  if (unionParts.length === 1) {
    return {
      bind,
      cteSql: `
        ${cteParts[0]},
        hybrid_matches AS (
          ${unionParts[0]}
        )
      `,
    };
  }

  return {
    bind,
    cteSql: `
      ${cteParts.join(",\n      ")},
      hybrid_matches AS (
        SELECT
          calendar_item_rowid,
          MIN(match_tier) AS match_tier,
          COALESCE(
            MIN(CASE WHEN match_tier = 0 THEN rank_score END),
            MIN(rank_score)
          ) AS rank_score
        FROM (
          ${unionParts.join("\n          UNION ALL\n")}
        )
        GROUP BY calendar_item_rowid
      )
    `,
  };
}

function buildCalendarSearchFilters(input: {
  readonly categories: ReadonlyArray<DocumentCalendarCategory> | undefined;
  readonly excludedSourceLocalIds: ReadonlyArray<string> | undefined;
  readonly sourceLocalIds: ReadonlyArray<string> | undefined;
}): {
  readonly bind: string[];
  readonly empty: boolean;
  readonly sql: string;
} {
  const clauses: string[] = [];
  const bind: string[] = [];

  if (input.categories !== undefined) {
    const categories = Array.from(new Set(input.categories)).filter(
      isDocumentCalendarCategory,
    );
    if (categories.length === 0) {
      return { bind: [], empty: true, sql: "" };
    }
    clauses.push(`item.category IN (${categories.map(() => "?").join(", ")})`);
    bind.push(...categories);
  }

  if (input.sourceLocalIds !== undefined) {
    const localIds = Array.from(new Set(input.sourceLocalIds)).filter(
      (id) => id.length > 0,
    );
    if (localIds.length === 0) {
      return { bind: [], empty: true, sql: "" };
    }
    clauses.push("item.local_id IN (SELECT value FROM json_each(?))");
    bind.push(JSON.stringify(localIds));
  }

  if (input.excludedSourceLocalIds !== undefined) {
    const excludedIds = Array.from(
      new Set(input.excludedSourceLocalIds),
    ).filter((id) => id.length > 0);
    if (excludedIds.length > 0) {
      clauses.push(
        "NOT (item.category = 'event' AND item.local_id IN (SELECT value FROM json_each(?)))",
      );
      bind.push(JSON.stringify(excludedIds));
    }
  }

  return {
    bind,
    empty: false,
    sql: clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : "",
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
    `${readString(row, "title")} ${readString(row, "location")} ${readString(row, "notes")}`,
  );
  return foldedShortTerms.every((term) => haystack.includes(term));
}

function mapCalendarSearchResultRow(
  row: SqlRow,
  highlightTerms: ReadonlyArray<string>,
): CalendarSearchResultRow | null {
  const item = mapCalendarItemRow(row);
  if (!item) {
    return null;
  }
  const inlineNotes = item.notes.replaceAll(/\s+/gu, " ").trim();
  return {
    ...item,
    locationSegments: highlightSearchText(item.location, highlightTerms),
    matchSource: readNumber(row, "match_tier") === 0 ? "word" : "trigram",
    notesSnippet: buildWindowedSearchSegments(inlineNotes, highlightTerms, {
      requireMatch: true,
    }),
    titleSegments: highlightSearchText(item.title, highlightTerms),
  };
}

async function queryPagedCalendarSearchRows(params: {
  readonly execSql: ExecSql;
  readonly foldedShortTerms: ReadonlyArray<string>;
  readonly limit: number;
  readonly offset: number;
  readonly sharedBind: ReadonlyArray<string | number>;
  readonly sharedCtes: string;
}): Promise<{ readonly pageRows: SqlRow[]; readonly totalCount: number }> {
  const { execSql, foldedShortTerms, limit, offset, sharedBind, sharedCtes } =
    params;

  if (foldedShortTerms.length > 0) {
    const candidateRows = await execSql(
      `${sharedCtes}
       SELECT
         calendar_item_rowid,
         match_tier,
         title,
         location,
         notes
       FROM matched_calendar_items
       ORDER BY ${RELEVANCE_ORDER_BY_SQL}`,
      [...sharedBind],
    );
    const matchingRowIds = candidateRows
      .filter((row) => matchesAllFoldedShortTerms(row, foldedShortTerms))
      .map((row) => readNumber(row, "calendar_item_rowid"));
    const totalCount = matchingRowIds.length;
    if (limit === 0 || offset >= totalCount) {
      return { pageRows: [], totalCount };
    }
    const pageRowIds = matchingRowIds.slice(offset, offset + limit);
    const pageRows = await execSql(
      `${sharedCtes}
       SELECT *
       FROM matched_calendar_items
       WHERE calendar_item_rowid IN (SELECT value FROM json_each(?))
       ORDER BY ${RELEVANCE_ORDER_BY_SQL}`,
      [...sharedBind, JSON.stringify(pageRowIds)],
    );
    return { pageRows, totalCount };
  }

  if (limit === 0) {
    const countRows = await execSql(
      `${sharedCtes}
       SELECT COUNT(*) AS total_count FROM matched_calendar_items`,
      [...sharedBind],
    );
    return {
      pageRows: [],
      totalCount: readNumber(countRows[0], "total_count"),
    };
  }

  const pageRows = await execSql(
    `${sharedCtes}
     SELECT
       m.*,
       (SELECT COUNT(*) FROM matched_calendar_items) AS total_count
     FROM matched_calendar_items m
     ORDER BY ${RELEVANCE_ORDER_BY_SQL}
     LIMIT ? OFFSET ?`,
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
     SELECT COUNT(*) AS total_count FROM matched_calendar_items`,
    [...sharedBind],
  );
  return {
    pageRows: [],
    totalCount: readNumber(countRows[0], "total_count"),
  };
}

/**
 * Search indexed local calendar items across all dates using the hybrid SQLite
 * FTS5 index (`unicode61` word/prefix matches ranked ahead of `trigram`
 * mid-token substring matches) over `title`, `location`, and `notes`.
 *
 * Honors the same Trash, ancestor-visibility, hidden-kind, and tombstone-hold
 * rules as `queryLocalCalendarItems`, and supports `excludedSourceLocalIds` so
 * hidden calendars are filtered in SQL without dropping enabled vault overlays.
 */
export async function searchLocalCalendarItems(
  input: SearchCalendarItemsInput & {
    readonly execSql?: ExecSql | null | undefined;
  },
): Promise<SearchCalendarItemsResult> {
  const { execSql } = input;
  if (!execSql) {
    return { items: [], totalCount: 0, unhydratedDocumentCount: 0 };
  }

  await ensureContainerTables(execSql);
  await sqlDocumentsPersistence.ensureSchema(execSql);
  await ensureDocumentCalendarSchema(execSql);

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
    return { items: [], totalCount: 0, unhydratedDocumentCount };
  }

  const filters = buildCalendarSearchFilters({
    categories: input.categories,
    excludedSourceLocalIds: input.excludedSourceLocalIds,
    sourceLocalIds: input.sourceLocalIds,
  });
  if (filters.empty) {
    return { items: [], totalCount: 0, unhydratedDocumentCount };
  }

  const candidates = buildScopeCandidatesSql(
    input.scope,
    documentKinds,
    visibility,
  );
  const matches = buildCalendarHybridMatchesCte(parsed);
  const sharedCtes = `
    WITH RECURSIVE
      ${candidates.ctesSql},
      ${matches.cteSql},
      matched_calendar_items AS NOT MATERIALIZED (
        SELECT
          item.calendar_item_rowid AS calendar_item_rowid,
          item.local_id AS local_id,
          d.document_id AS document_id,
          sd.container_id AS container_id,
          d.document_kind AS document_kind,
          d.title AS document_title,
          d.updated_at AS updated_at,
          doc.effective_access_level AS effective_access_level,
          ci.calendar_color AS calendar_color,
          item.item_key AS item_key,
          item.category AS category,
          item.title AS title,
          item.all_day AS all_day,
          item.start_date AS start_date,
          item.start_time AS start_time,
          item.end_date AS end_date,
          item.end_time AS end_time,
          item.time_zone AS time_zone,
          item.location AS location,
          item.notes AS notes,
          item.repeat AS repeat,
          item.repeat_interval AS repeat_interval,
          item.repeat_until AS repeat_until,
          item.exdates AS exdates,
          item.row_id AS row_id,
          hm.match_tier AS match_tier,
          hm.rank_score AS rank_score
        FROM hybrid_matches hm
        INNER JOIN "${DOCUMENT_CALENDAR_ITEMS_TABLE}" item
          ON item.calendar_item_rowid = hm.calendar_item_rowid
        INNER JOIN scoped_documents sd
          ON sd.local_id = item.local_id
        INNER JOIN document_projection d
          ON d.local_id = sd.local_id
        INNER JOIN documents doc
          ON doc.app_kind = 'documents'
         AND doc.local_id = sd.local_id
        LEFT JOIN "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
          ON ci.local_id = sd.local_id
        WHERE ${hydratedProjectionSql("d.local_id", "documents")}
          ${filters.sql}
      )
  `;
  const foldedShortTerms =
    parsed.trigramMatchExpr !== null
      ? parsed.shortTerms.map((term) => foldSearchText(term))
      : [];

  const { pageRows, totalCount } = await queryPagedCalendarSearchRows({
    execSql,
    foldedShortTerms,
    limit: normalizeLimit(input.limit),
    offset: normalizeOffset(input.offset),
    sharedBind: [...candidates.bind, ...matches.bind, ...filters.bind],
    sharedCtes,
  });

  return {
    items: pageRows.flatMap((row) => {
      const mapped = mapCalendarSearchResultRow(row, parsed.highlightTerms);
      return mapped ? [mapped] : [];
    }),
    totalCount,
    unhydratedDocumentCount,
  };
}
