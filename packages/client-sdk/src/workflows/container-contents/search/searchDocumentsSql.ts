import { deriveOrganizationTrashSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "../../../data/documents/documentSummary";
import {
  DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  DOCUMENT_SEARCH_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/documentSearchSchema";
import type { ExecSql, SqlRow } from "../../../data/sqlite/sqlSchema";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import { getContainerDisplayNameSql } from "../documentQueries/sql";
import type { ParsedHybridSearchQuery } from "./searchQueryParser";
import type { DocumentSearchScope, DocumentSearchSort } from "./searchTypes";

export interface ContainerVisibilityOptions {
  readonly currentOrganizationId?: string | null | undefined;
  readonly visibleForeignSystemContainerNames?:
    | ReadonlyArray<string>
    | undefined;
  readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
}

function readNumber(row: SqlRow | undefined, key: string): number {
  const value = row?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function buildContainerSystemSlotFilter(
  alias: string,
  visibility: ContainerVisibilityOptions,
  extraAllowedContainerIds: ReadonlyArray<string> = [],
): { readonly bind: string[]; readonly sql: string } {
  const clauses = [`${alias}.system_slot IS NULL`];
  const bind: string[] = [];

  const visibleSlots = Array.from(new Set(visibility.visibleSystemSlots ?? []));
  if (visibleSlots.length > 0) {
    clauses.push(
      `${alias}.system_slot IN (${visibleSlots.map(() => "?").join(", ")})`,
    );
    bind.push(...visibleSlots);
  }

  const foreignNames = Array.from(
    new Set(visibility.visibleForeignSystemContainerNames ?? []),
  );
  if (foreignNames.length > 0 && visibility.currentOrganizationId) {
    clauses.push(
      `(${alias}.organization_id != '' AND ${alias}.organization_id != ? AND ${getContainerDisplayNameSql(alias)} IN (${foreignNames.map(() => "?").join(", ")}))`,
    );
    bind.push(visibility.currentOrganizationId, ...foreignNames);
  }

  if (extraAllowedContainerIds.length > 0) {
    clauses.push(
      `${alias}.id IN (${extraAllowedContainerIds.map(() => "?").join(", ")})`,
    );
    bind.push(...extraAllowedContainerIds);
  }

  let sql = `(${clauses.join(" OR ")})`;
  // Reject foreign-org containers carrying the viewer's own Trash system slot.
  if (visibility.currentOrganizationId) {
    const viewerTrashSlot = deriveOrganizationTrashSystemSlot(
      visibility.currentOrganizationId,
    );
    sql = `(${sql} AND NOT (${alias}.organization_id != '' AND ${alias}.organization_id != ? AND ${alias}.system_slot = ?))`;
    bind.push(visibility.currentOrganizationId, viewerTrashSlot);
  }

  return { bind, sql };
}

function buildFolderScopedContainersCte(
  scope: Extract<DocumentSearchScope, { kind: "folder" }>,
  visibility: ContainerVisibilityOptions,
): {
  readonly bind: (string | number)[];
  readonly cteSql: string;
} {
  const trashIds = Array.from(new Set(scope.trashContainerIds ?? []));
  // Verify the entire ancestor chain of scope.containerId is hydrated and
  // visible so direct folder routes into a subfolder of a hidden built-in
  // system container or an unhydrated parent cannot bypass visibility gating.
  const ancestorSlotFilter = buildContainerSystemSlotFilter(
    "a",
    visibility,
    trashIds,
  );
  const ancestorCheckCte = `
    target_ancestors(id, parent_id) AS (
      SELECT c.id, c.parent_id
      FROM containers c
      WHERE c.id = ?
      UNION
      SELECT p.id, p.parent_id
      FROM containers p
      INNER JOIN target_ancestors child ON p.id = child.parent_id
    )
  `;
  const ancestorVisibleGuard = `
    NOT EXISTS (
      SELECT 1
      FROM target_ancestors a_id
      INNER JOIN containers a ON a.id = a_id.id
      WHERE NOT (
        ${hydratedProjectionSql("a.id", "container-metadata")}
        AND ${ancestorSlotFilter.sql}
      )
    )
  `;
  const includeSubfolders = scope.includeSubfolders !== false;
  if (!includeSubfolders) {
    return {
      bind: [scope.containerId, scope.containerId, ...ancestorSlotFilter.bind],
      cteSql: `
        ${ancestorCheckCte},
        scoped_containers(id) AS (
          SELECT c.id
          FROM containers c
          WHERE c.id = ?
            AND ${ancestorVisibleGuard}
        )
      `,
    };
  }

  const excludedChildTrashIds = trashIds.filter(
    (id) => id !== scope.containerId,
  );
  const childSlotFilter = buildContainerSystemSlotFilter("child", visibility);
  const childTrashExclusionSql =
    excludedChildTrashIds.length > 0
      ? `AND child.id NOT IN (${excludedChildTrashIds.map(() => "?").join(", ")})`
      : "";

  return {
    bind: [
      scope.containerId,
      scope.containerId,
      ...ancestorSlotFilter.bind,
      ...childSlotFilter.bind,
      ...excludedChildTrashIds,
    ],
    cteSql: `
      ${ancestorCheckCte},
      scoped_containers(id) AS (
        SELECT c.id
        FROM containers c
        WHERE c.id = ?
          AND ${ancestorVisibleGuard}
        UNION
        SELECT child.id
        FROM containers child
        INNER JOIN scoped_containers parent ON child.parent_id = parent.id
        WHERE ${hydratedProjectionSql("child.id", "container-metadata")}
          AND ${childSlotFilter.sql}
          ${childTrashExclusionSql}
      )
    `,
  };
}

function buildGlobalContainerBranchWhere(params: {
  readonly alias: string;
  readonly excludedTrashIds: ReadonlyArray<string>;
  readonly includedTrashIds: ReadonlyArray<string>;
  readonly organizationId?: string | null | undefined;
  readonly visibility: ContainerVisibilityOptions;
}): { readonly bind: string[]; readonly sql: string } {
  const { alias, excludedTrashIds, includedTrashIds, visibility } = params;
  const slotFilter = buildContainerSystemSlotFilter(
    alias,
    visibility,
    includedTrashIds,
  );
  const conditions = [
    hydratedProjectionSql(`${alias}.id`, "container-metadata"),
    slotFilter.sql,
  ];
  const bind: string[] = [...slotFilter.bind];

  if (excludedTrashIds.length > 0) {
    conditions.push(
      `${alias}.id NOT IN (${excludedTrashIds.map(() => "?").join(", ")})`,
    );
    bind.push(...excludedTrashIds);
  }
  if (params.organizationId) {
    conditions.push(`${alias}.organization_id = ?`);
    bind.push(params.organizationId);
  }
  return { bind, sql: conditions.join(" AND ") };
}

function buildScopedContainersCte(
  scope: DocumentSearchScope,
  visibility: ContainerVisibilityOptions,
): {
  readonly bind: (string | number)[];
  readonly cteSql: string;
} {
  if (scope.kind === "folder") {
    return buildFolderScopedContainersCte(scope, visibility);
  }

  const trashIds = Array.from(new Set(scope.trashContainerIds ?? []));
  const excludedTrashIds = scope.includeTrash === true ? [] : trashIds;
  const includedTrashIds = scope.includeTrash === true ? trashIds : [];
  const rootWhere = buildGlobalContainerBranchWhere({
    alias: "c",
    excludedTrashIds,
    includedTrashIds,
    organizationId: scope.organizationId,
    visibility,
  });
  const childWhere = buildGlobalContainerBranchWhere({
    alias: "child",
    excludedTrashIds,
    includedTrashIds,
    organizationId: scope.organizationId,
    visibility,
  });

  // Walk from visible hydrated roots using UNION (deduplicated) so parent
  // cycles terminate and descendants of hidden or unhydrated containers are
  // never visited.
  return {
    bind: [...rootWhere.bind, ...childWhere.bind],
    cteSql: `
      scoped_containers(id) AS (
        SELECT c.id
        FROM containers c
        WHERE (
            c.parent_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM containers p WHERE p.id = c.parent_id)
          )
          AND ${rootWhere.sql}
        UNION
        SELECT child.id
        FROM containers child
        INNER JOIN scoped_containers parent ON child.parent_id = parent.id
        WHERE ${childWhere.sql}
      )
    `,
  };
}

/**
 * The word (`unicode61`) and `trigram` FTS5 tables behind one hybrid search,
 * the rowid alias their matches carry, and the `bm25` column weights.
 */
export interface HybridFtsIndex {
  readonly bm25Weights: string;
  readonly rowidColumn: string;
  readonly trigramTable: string;
  readonly wordTable: string;
}

export const DOCUMENT_SEARCH_FTS_INDEX: HybridFtsIndex = {
  bm25Weights: "10.0, 4.0, 3.0, 2.0",
  rowidColumn: "search_rowid",
  trigramTable: DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  wordTable: DOCUMENT_SEARCH_FTS_WORD_TABLE,
};

/**
 * Builds `hybrid_matches`: word matches (tier 0) ranked ahead of trigram
 * substring matches (tier 1), one row per matched rowid.
 */
export function buildHybridMatchesCte(
  parsed: ParsedHybridSearchQuery,
  index: HybridFtsIndex,
): {
  readonly bind: (string | number)[];
  readonly cteSql: string;
} {
  const { rowidColumn } = index;
  const cteParts: string[] = [];
  const unionParts: string[] = [];
  const bind: (string | number)[] = [];
  const tiers = [
    { cte: "word_matches", expr: parsed.wordMatchExpr, table: index.wordTable },
    {
      cte: "trigram_matches",
      expr: parsed.trigramMatchExpr,
      table: index.trigramTable,
    },
  ];

  for (const [matchTier, { cte, expr, table }] of tiers.entries()) {
    if (expr === null) continue;
    cteParts.push(`
      ${cte} AS MATERIALIZED (
        SELECT
          rowid AS ${rowidColumn},
          ${matchTier} AS match_tier,
          bm25("${table}", ${index.bm25Weights}) AS rank_score
        FROM "${table}"
        WHERE "${table}" MATCH ?
      )
    `);
    unionParts.push(
      `SELECT ${rowidColumn}, match_tier, rank_score FROM ${cte}`,
    );
    bind.push(expr);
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
          ${rowidColumn},
          MIN(match_tier) AS match_tier,
          COALESCE(
            MIN(CASE WHEN match_tier = 0 THEN rank_score END),
            MIN(rank_score)
          ) AS rank_score
        FROM (
          ${unionParts.join("\n          UNION ALL\n")}
        )
        GROUP BY ${rowidColumn}
      )
    `,
  };
}

export function buildOrderBySql(sort: DocumentSearchSort): string {
  const direction = sort.direction === "desc" ? "DESC" : "ASC";
  switch (sort.key) {
    case "modified":
      return `updated_at ${direction}, title COLLATE NOCASE ASC, local_id ASC`;
    case "name":
      return `title COLLATE NOCASE ${direction}, updated_at DESC, local_id ASC`;
    case "type":
      return `document_kind COLLATE NOCASE ${direction}, title COLLATE NOCASE ASC, local_id ASC`;
    case "relevance":
      return "match_tier ASC, rank_score ASC, updated_at DESC, title COLLATE NOCASE ASC, local_id ASC";
  }
}

function hiddenKindsBindSql(): {
  readonly bind: string[];
  readonly sql: string;
} {
  const kinds = [...HIDDEN_DOCUMENT_SUMMARY_KINDS];
  return {
    bind: kinds,
    sql: kinds.map(() => "?").join(", "),
  };
}

export function buildScopeCandidatesSql(
  scope: DocumentSearchScope,
  documentKinds: ReadonlyArray<string>,
  visibility: ContainerVisibilityOptions = {},
): {
  readonly bind: (string | number)[];
  readonly ctesSql: string;
} {
  const scopedContainers = buildScopedContainersCte(scope, visibility);
  const hiddenKinds = hiddenKindsBindSql();
  const bind: (string | number)[] = [...scopedContainers.bind];
  const kindFilter =
    documentKinds.length > 0
      ? `AND d.document_kind IN (${documentKinds.map(() => "?").join(", ")})`
      : "";
  const hiddenAndKindBind = [...hiddenKinds.bind, ...documentKinds];
  bind.push(...hiddenAndKindBind, ...hiddenAndKindBind);

  const ctesSql = `
    ${scopedContainers.cteSql},
    scoped_placements AS (
      SELECT
        d.local_id AS local_id,
        d.container_id AS container_id,
        1 AS is_primary
      FROM document_projection d
      INNER JOIN scoped_containers sc ON sc.id = d.container_id
      WHERE d.document_kind NOT IN (${hiddenKinds.sql})
        ${kindFilter}
        AND NOT EXISTS (
          SELECT 1
          FROM container_document_tombstone_holds hold
          WHERE hold.document_id = d.document_id
            AND hold.container_id = d.container_id
            AND hold.hidden = 1
        )

      UNION ALL

      SELECT
        d.local_id AS local_id,
        linked.container_id AS container_id,
        0 AS is_primary
      FROM document_container_projection linked
      INNER JOIN scoped_containers sc ON sc.id = linked.container_id
      INNER JOIN document_projection d ON d.document_id = linked.document_id
      WHERE d.document_kind NOT IN (${hiddenKinds.sql})
        ${kindFilter}
        AND (d.container_id IS NULL OR d.container_id != linked.container_id)
        AND NOT EXISTS (
          SELECT 1
          FROM container_document_tombstone_holds hold
          WHERE hold.document_id = linked.document_id
            AND hold.container_id = linked.container_id
            AND hold.hidden = 1
        )
    ),
    scoped_documents AS (
      SELECT
        local_id,
        COALESCE(
          MIN(CASE WHEN is_primary = 1 THEN container_id END),
          MIN(container_id)
        ) AS container_id,
        COUNT(DISTINCT container_id) AS linked_container_count
      FROM scoped_placements
      GROUP BY local_id
    )
  `;

  return { bind, ctesSql };
}

export async function countUnhydratedDocumentsInScope(
  execSql: ExecSql,
  scope: DocumentSearchScope,
  documentKinds: ReadonlyArray<string>,
  visibility: ContainerVisibilityOptions = {},
): Promise<number> {
  const candidates = buildScopeCandidatesSql(scope, documentKinds, visibility);
  const rows = await execSql(
    `WITH RECURSIVE ${candidates.ctesSql}
     SELECT COUNT(*) AS unhydrated_count
     FROM scoped_documents sd
     INNER JOIN documents stored
       ON stored.app_kind = 'documents'
       AND stored.local_id = sd.local_id
     WHERE stored.document_id IS NOT NULL
       AND stored.snapshot_end_version = ''`,
    candidates.bind,
  );
  return readNumber(rows[0], "unhydrated_count");
}
