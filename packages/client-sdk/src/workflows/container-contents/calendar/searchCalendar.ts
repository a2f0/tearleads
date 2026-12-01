import {
  DOCUMENT_CALENDAR_INDEX_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
  DOCUMENT_CALENDAR_ITEMS_TABLE,
} from "../../../data/sqlite/schema/documentCalendarSchema";
import type { ExecSql, SqlRow } from "../../../data/sqlite/sqlSchema";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import {
  buildHybridMatchesCte,
  type HybridFtsIndex,
} from "../search/searchDocumentsSql";
import { parseHybridSearchQuery } from "../search/searchQueryParser";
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
import {
  buildCalendarItemFilters,
  CALENDAR_ITEM_COLUMNS_SQL,
  mapCalendarItemRow,
  prepareCalendarScope,
} from "./queryCalendar";

const DEFAULT_CALENDAR_SEARCH_LIMIT = 100;
const MAX_CALENDAR_SEARCH_LIMIT = 500;

const CALENDAR_ITEMS_FTS_INDEX: HybridFtsIndex = {
  bm25Weights: "10.0, 5.0, 2.0",
  rowidColumn: "calendar_item_rowid",
  trigramTable: DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  wordTable: DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
};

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

  const { candidates, unhydratedDocumentCount } = await prepareCalendarScope(
    execSql,
    input,
  );
  const parsed = parseHybridSearchQuery(input.query);
  if (parsed.isEmpty) {
    return { items: [], totalCount: 0, unhydratedDocumentCount };
  }

  const filters = buildCalendarItemFilters({
    categories: input.categories,
    excludedSourceLocalIds: input.excludedSourceLocalIds,
    sourceLocalIds: input.sourceLocalIds,
  });
  if (filters.empty) {
    return { items: [], totalCount: 0, unhydratedDocumentCount };
  }

  const matches = buildHybridMatchesCte(parsed, CALENDAR_ITEMS_FTS_INDEX);
  const sharedCtes = `
    WITH RECURSIVE
      ${candidates.ctesSql},
      ${matches.cteSql},
      matched_calendar_items AS NOT MATERIALIZED (
        SELECT
          item.calendar_item_rowid AS calendar_item_rowid,
          ${CALENDAR_ITEM_COLUMNS_SQL},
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
