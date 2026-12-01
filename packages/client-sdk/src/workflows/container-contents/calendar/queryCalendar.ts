import {
  type DocumentCalendarCategory,
  type DocumentCalendarRecurrence,
  isDocumentCalendarCategory,
  isDocumentCalendarRecurrence,
  isValidIsoCalendarDate,
  parseCalendarExdates,
} from "../../../data/documents";
import {
  canWriteEffectiveAccessLevel,
  normalizeEffectiveAccessLevel,
} from "../../../data/keying/accessLevel";
import { ensureContainerTables } from "../../../data/persistence/container-contents/containerPersistence";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  DOCUMENT_CALENDAR_INDEX_TABLE,
  DOCUMENT_CALENDAR_ITEMS_TABLE,
} from "../../../data/sqlite/schema/documentCalendarSchema";
import type { ExecSql, SqlRow } from "../../../data/sqlite/sqlSchema";
import { ensureDocumentCalendarSchema } from "../../documents";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import { getContainerDisplayNameSql } from "../documentQueries/sql";
import {
  buildScopeCandidatesSql,
  countUnhydratedDocumentsInScope,
} from "../search/searchDocumentsSql";
import type {
  CalendarItemRow,
  CalendarSourceRow,
  ListCalendarSourcesInput,
  ListCalendarSourcesResult,
  QueryCalendarItemsInput,
  QueryCalendarItemsResult,
} from "./calendarTypes";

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

function mapCalendarSourceRow(row: SqlRow): CalendarSourceRow {
  return {
    canWrite: canWriteEffectiveAccessLevel(
      normalizeEffectiveAccessLevel(
        readNullableString(row, "effective_access_level"),
      ),
    ),
    color: readNullableString(row, "calendar_color"),
    containerId: readString(row, "container_id"),
    containerName: readString(row, "container_name"),
    description: readNullableString(row, "calendar_description"),
    documentId: readNullableString(row, "document_id"),
    linkedContainerCount: Math.max(
      1,
      readNumber(row, "linked_container_count"),
    ),
    localId: readString(row, "local_id"),
    organizationId: readString(row, "organization_id"),
    timeZone: readNullableString(row, "calendar_time_zone"),
    title: readString(row, "title"),
    updatedAt: readString(row, "updated_at"),
  };
}

export function mapCalendarItemRow(row: SqlRow): CalendarItemRow | null {
  const rawCategory = readString(row, "category");
  if (!isDocumentCalendarCategory(rawCategory)) {
    return null;
  }
  const rawRepeat = readString(row, "repeat");
  const repeat: DocumentCalendarRecurrence = isDocumentCalendarRecurrence(
    rawRepeat,
  )
    ? rawRepeat
    : "";
  const category: DocumentCalendarCategory = rawCategory;
  return {
    allDay: readNumber(row, "all_day") !== 0,
    calendarColor: readNullableString(row, "calendar_color"),
    canWrite: canWriteEffectiveAccessLevel(
      normalizeEffectiveAccessLevel(
        readNullableString(row, "effective_access_level"),
      ),
    ),
    category,
    containerId: readString(row, "container_id"),
    documentId: readNullableString(row, "document_id"),
    documentKind: readString(row, "document_kind"),
    documentTitle: readString(row, "document_title"),
    endDate: readString(row, "end_date"),
    endTime: readNullableString(row, "end_time"),
    exdates: parseCalendarExdates(readString(row, "exdates")),
    itemKey: readString(row, "item_key"),
    localId: readString(row, "local_id"),
    location: readString(row, "location"),
    notes: readString(row, "notes"),
    repeat,
    repeatInterval: Math.max(1, Math.floor(readNumber(row, "repeat_interval"))),
    repeatUntil: readNullableString(row, "repeat_until"),
    rowId: readNullableString(row, "row_id"),
    startDate: readString(row, "start_date"),
    startTime: readNullableString(row, "start_time"),
    timeZone: readNullableString(row, "time_zone"),
    title: readString(row, "title"),
    updatedAt: readString(row, "updated_at"),
  };
}

/**
 * Prepares a calendar read over `input.scope`: ensures the local tables exist,
 * counts scoped documents that are not hydrated yet, and builds the
 * `scoped_documents` CTEs with Trash, ancestor-visibility, hidden-kind, and
 * tombstone-hold rules applied.
 */
export async function prepareCalendarScope(
  execSql: ExecSql,
  input: ListCalendarSourcesInput,
): Promise<{
  readonly candidates: ReturnType<typeof buildScopeCandidatesSql>;
  readonly unhydratedDocumentCount: number;
}> {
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
  const unhydratedDocumentCount = await countUnhydratedDocumentsInScope(
    execSql,
    input.scope,
    documentKinds,
    visibility,
  );
  return {
    candidates: buildScopeCandidatesSql(input.scope, documentKinds, visibility),
    unhydratedDocumentCount,
  };
}

/**
 * List hydrated local calendar documents (indexed rows where
 * `is_calendar_source = 1`) visible within the requested folder or global
 * scope, honoring Trash, ancestor-visibility, and tombstone-hold rules.
 */
export async function listLocalCalendarSources(
  input: ListCalendarSourcesInput & {
    readonly execSql?: ExecSql | null | undefined;
  },
): Promise<ListCalendarSourcesResult> {
  const { execSql } = input;
  if (!execSql) {
    return { sources: [], unhydratedDocumentCount: 0 };
  }

  const { candidates, unhydratedDocumentCount } = await prepareCalendarScope(
    execSql,
    input,
  );
  const rows = await execSql(
    `WITH RECURSIVE
       ${candidates.ctesSql}
     SELECT
       d.local_id AS local_id,
       d.document_id AS document_id,
       sd.container_id AS container_id,
       sd.linked_container_count AS linked_container_count,
       COALESCE(c.organization_id, '') AS organization_id,
       COALESCE(${getContainerDisplayNameSql("c")}, '') AS container_name,
       doc.effective_access_level AS effective_access_level,
       d.title AS title,
       d.updated_at AS updated_at,
       ci.calendar_color AS calendar_color,
       ci.calendar_description AS calendar_description,
       ci.calendar_time_zone AS calendar_time_zone
     FROM scoped_documents sd
     INNER JOIN "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
       ON ci.local_id = sd.local_id
      AND ci.is_calendar_source = 1
     INNER JOIN document_projection d
       ON d.local_id = sd.local_id
     INNER JOIN documents doc
       ON doc.app_kind = 'documents'
      AND doc.local_id = sd.local_id
     LEFT JOIN containers c
       ON c.id = sd.container_id
     WHERE ${hydratedProjectionSql("d.local_id", "documents")}
     ORDER BY d.title COLLATE NOCASE ASC, d.local_id ASC`,
    candidates.bind,
  );

  return {
    sources: rows.map(mapCalendarSourceRow),
    unhydratedDocumentCount,
  };
}

/**
 * Filters calendar items to `categories` and `sourceLocalIds` when given (an
 * empty list matches nothing), and drops events of `excludedSourceLocalIds`
 * (hidden calendars) while keeping their other items.
 */
export function buildCalendarItemFilters(input: {
  readonly categories?: ReadonlyArray<DocumentCalendarCategory> | undefined;
  readonly excludedSourceLocalIds?: ReadonlyArray<string> | undefined;
  readonly sourceLocalIds?: ReadonlyArray<string> | undefined;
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
    // Bind as a single JSON array so large calendar/document filter lists
    // never exhaust SQLite's bound-variable budget.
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

const CALENDAR_ITEMS_RANGE_PREDICATE = `
  (
    (item.repeat = '' AND item.start_date <= ? AND item.end_date >= ?)
    OR (
      item.repeat != ''
      AND item.start_date <= ?
      AND (
        item.repeat_until IS NULL
        OR item.repeat_until >= ?
        OR (
          item.end_date > item.start_date
          AND julianday(item.repeat_until)
            + (julianday(item.end_date) - julianday(item.start_date))
            >= julianday(?)
        )
      )
    )
  )
`;

/** Columns `mapCalendarItemRow` reads, over `item`, `sd`, `d`, `doc`, and `ci`. */
export const CALENDAR_ITEM_COLUMNS_SQL = `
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
       item.row_id AS row_id`;

function buildCalendarItemsQuerySql(
  ctesSql: string,
  filtersSql: string,
): string {
  return `WITH RECURSIVE
       ${ctesSql}
     SELECT ${CALENDAR_ITEM_COLUMNS_SQL}
     FROM scoped_documents sd
     INNER JOIN "${DOCUMENT_CALENDAR_ITEMS_TABLE}" item
       ON item.local_id = sd.local_id
     INNER JOIN document_projection d
       ON d.local_id = sd.local_id
     INNER JOIN documents doc
       ON doc.app_kind = 'documents'
      AND doc.local_id = sd.local_id
     LEFT JOIN "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
       ON ci.local_id = sd.local_id
     WHERE ${hydratedProjectionSql("d.local_id", "documents")}
       ${filtersSql}
       AND ${CALENDAR_ITEMS_RANGE_PREDICATE}
     ORDER BY
       item.start_date ASC,
       item.all_day DESC,
       COALESCE(item.start_time, '') ASC,
       item.title COLLATE NOCASE ASC,
       item.local_id ASC,
       item.item_key ASC`;
}

/**
 * Query indexed calendar items overlapping `[rangeStart, rangeEnd]` (inclusive,
 * `YYYY-MM-DD`). Non-repeating rows are filtered by exact date overlap;
 * repeating rows are returned whenever their recurrence span can produce an
 * occurrence overlapping `[rangeStart, rangeEnd]` so callers can expand
 * occurrences in the target date window.
 */
export async function queryLocalCalendarItems(
  input: QueryCalendarItemsInput & {
    readonly execSql?: ExecSql | null | undefined;
  },
): Promise<QueryCalendarItemsResult> {
  const { execSql } = input;
  if (!execSql) {
    return { items: [], unhydratedDocumentCount: 0 };
  }

  const { candidates, unhydratedDocumentCount } = await prepareCalendarScope(
    execSql,
    input,
  );
  const rangeStart = input.rangeStart.trim();
  const rangeEnd = input.rangeEnd.trim();
  if (
    !isValidIsoCalendarDate(rangeStart) ||
    !isValidIsoCalendarDate(rangeEnd) ||
    rangeEnd < rangeStart
  ) {
    return { items: [], unhydratedDocumentCount };
  }

  const filters = buildCalendarItemFilters({
    categories: input.categories,
    sourceLocalIds: input.sourceLocalIds,
  });
  if (filters.empty) {
    return { items: [], unhydratedDocumentCount };
  }

  const rows = await execSql(
    buildCalendarItemsQuerySql(candidates.ctesSql, filters.sql),
    [
      ...candidates.bind,
      ...filters.bind,
      rangeEnd,
      rangeStart,
      rangeEnd,
      rangeStart,
      rangeStart,
    ],
  );

  return {
    items: rows.flatMap((row) => {
      const mapped = mapCalendarItemRow(row);
      return mapped ? [mapped] : [];
    }),
    unhydratedDocumentCount,
  };
}
