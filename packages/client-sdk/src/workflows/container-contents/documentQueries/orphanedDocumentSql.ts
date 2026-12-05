import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "../../../data/documents/documentSummary";

export interface RecoveryOrganizationFilterInput {
  readonly accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  readonly currentOrganizationId?: string | null | undefined;
}

export function normalizeAccessibleOrganizationIds(
  ids: ReadonlyArray<string> | undefined,
): string[] | undefined {
  if (ids === undefined) return undefined;
  const normalized = Array.from(
    new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0)),
  );
  // Treat an empty list the same as omitted so callers whose organization list
  // has not loaded yet only see the active org and unattributed local state.
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Builds the organization predicate + bind values for orphaned documents.
 *
 * When `accessibleOrganizationIds` is omitted, only the active organization and
 * unattributed device-first rows match. When provided, rows attributed to a
 * detached organization (not in `accessibleOrganizationIds`) also match so
 * whole-organization revocations surface in Recovery instead of hiding local
 * work.
 */
function buildOrphanedDocumentOrganizationFilter(
  columnSql: string,
  input: RecoveryOrganizationFilterInput,
): { bind: string[]; sql: string } {
  const accessible = normalizeAccessibleOrganizationIds(
    input.accessibleOrganizationIds,
  );
  const currentOrgId = input.currentOrganizationId?.trim() ?? "";
  if (accessible === undefined) {
    return {
      bind: [currentOrgId],
      sql: `(${columnSql} = ? OR ${columnSql} IS NULL OR ${columnSql} = '')`,
    };
  }
  const placeholders = accessible.map(() => "?").join(", ");
  return {
    bind: [currentOrgId, ...accessible],
    sql: `(${columnSql} = ? OR ${columnSql} IS NULL OR ${columnSql} = '' OR ${columnSql} NOT IN (${placeholders}))`,
  };
}

export function getOrphanedDocumentWhereSql(input: {
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
  currentOrganizationId?: string | null | undefined;
  documentIdSql: string;
  projectionAlias: string;
  placementSql?: string;
}): string {
  const { documentIdSql, projectionAlias } = input;
  const orgFilter = buildOrphanedDocumentOrganizationFilter(
    `${projectionAlias}.organization_id`,
    {
      accessibleOrganizationIds: input.accessibleOrganizationIds,
      currentOrganizationId: input.currentOrganizationId,
    },
  );
  const placementSql =
    input.placementSql ??
    `
    (
      ${projectionAlias}.container_id IS NULL
      OR EXISTS (
        SELECT 1 FROM container_document_tombstone_holds primary_hold
        WHERE primary_hold.document_id = ${documentIdSql}
          AND primary_hold.container_id = ${projectionAlias}.container_id
          AND primary_hold.hidden = 1
      )
    )`;
  return `
    ${placementSql}
    AND ${orgFilter.sql}
    AND ${projectionAlias}.document_kind NOT IN (${HIDDEN_DOCUMENT_SUMMARY_KINDS.map(
      () => "?",
    ).join(", ")})
    AND (
      ${documentIdSql} IS NULL
      OR NOT EXISTS (
        SELECT 1
        FROM document_container_projection link
        WHERE link.document_id = ${documentIdSql}
          AND NOT EXISTS (
            SELECT 1 FROM container_document_tombstone_holds link_hold
            WHERE link_hold.document_id = link.document_id
              AND link_hold.container_id = link.container_id
              AND link_hold.hidden = 1
          )
      )
    )
  `;
}

export function getOrphanedDocumentQueryBind(
  currentOrganizationId: string | null | undefined,
  accessibleOrganizationIds?: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  const orgFilter = buildOrphanedDocumentOrganizationFilter("organization_id", {
    accessibleOrganizationIds,
    currentOrganizationId,
  });
  return [...orgFilter.bind, ...HIDDEN_DOCUMENT_SUMMARY_KINDS];
}
