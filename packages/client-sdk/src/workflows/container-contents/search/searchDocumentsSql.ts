import { documentAvatarColumnSql } from "../../../data/persistence/container-contents/documentAvatarColumn";
import {
  CONTAINER_SEARCH_CONTENT_TABLE,
  CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  CONTAINER_SEARCH_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/containerSearchSchema";
import {
  DOCUMENT_SEARCH_CONTENT_TABLE,
  DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  DOCUMENT_SEARCH_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/documentSearchSchema";
import { hydratedProjectionSql } from "../documentQueries/hydrationSql";
import {
  CONTAINER_SYNC_STATE_COLUMNS_SQL,
  DOCUMENT_SYNC_STATE_COLUMNS_SQL,
  getContainerContentsContainerPendingStateCtes,
  getContainerContentsDocumentPendingStateCtes,
  getContainerDisplayNameSql,
  getContainerPendingStateJoinsSql,
  getDocumentPendingStateJoinsSql,
} from "../documentQueries/sql";
import type { ParsedHybridSearchQuery } from "./searchQueryParser";
import type { DocumentSearchSort } from "./searchTypes";

export {
  buildScopeCandidatesSql,
  countUnhydratedDocumentsInScope,
} from "./searchScopeSql";

/**
 * The word (`unicode61`) and `trigram` FTS5 tables behind one hybrid search,
 * the rowid alias their matches carry, and the `bm25` column weights.
 */
export interface HybridFtsIndex {
  readonly ctePrefix?: string | undefined;
  readonly rowidColumn: string;
  readonly trigramBm25Weights: string;
  readonly trigramTable: string;
  readonly wordBm25Weights: string;
  readonly wordTable: string;
}

const DOCUMENT_SEARCH_FTS_INDEX: HybridFtsIndex = {
  rowidColumn: "search_rowid",
  trigramBm25Weights: "10.0, 4.0, 3.0, 2.0",
  trigramTable: DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  wordBm25Weights: "10.0, 4.0, 3.0, 2.0, 1.0",
  wordTable: DOCUMENT_SEARCH_FTS_WORD_TABLE,
};

const CONTAINER_SEARCH_FTS_INDEX: HybridFtsIndex = {
  ctePrefix: "container_",
  rowidColumn: "search_rowid",
  trigramBm25Weights: "10.0",
  trigramTable: CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  wordBm25Weights: "10.0, 1.0",
  wordTable: CONTAINER_SEARCH_FTS_WORD_TABLE,
};

/**
 * Builds `<prefix>hybrid_matches`: word matches (tier 0) ranked ahead of
 * trigram substring matches (tier 1), one row per matched rowid.
 */
export function buildHybridMatchesCte(
  parsed: ParsedHybridSearchQuery,
  index: HybridFtsIndex,
): {
  readonly bind: (string | number)[];
  readonly cteSql: string;
} {
  const { rowidColumn } = index;
  const prefix = index.ctePrefix ?? "";
  const cteParts: string[] = [];
  const unionParts: string[] = [];
  const bind: (string | number)[] = [];
  const tiers = [
    {
      bm25Weights: index.wordBm25Weights,
      cte: `${prefix}word_matches`,
      expr: parsed.wordMatchExpr,
      table: index.wordTable,
    },
    {
      bm25Weights: index.trigramBm25Weights,
      cte: `${prefix}trigram_matches`,
      expr: parsed.trigramMatchExpr,
      table: index.trigramTable,
    },
  ];

  for (const [
    matchTier,
    { bm25Weights, cte, expr, table },
  ] of tiers.entries()) {
    if (expr === null) continue;
    cteParts.push(`
      ${cte} AS MATERIALIZED (
        SELECT
          rowid AS ${rowidColumn},
          ${matchTier} AS match_tier,
          bm25("${table}", ${bm25Weights}) AS rank_score
        FROM "${table}"
        WHERE "${table}" MATCH ?
      )
    `);
    unionParts.push(
      `SELECT ${rowidColumn}, match_tier, rank_score FROM ${cte}`,
    );
    bind.push(expr);
  }

  const hybridCteName = `${prefix}hybrid_matches`;
  if (unionParts.length === 1) {
    return {
      bind,
      cteSql: `
        ${cteParts[0]},
        ${hybridCteName} AS (
          ${unionParts[0]}
        )
      `,
    };
  }

  return {
    bind,
    cteSql: `
      ${cteParts.join(",\n      ")},
      ${hybridCteName} AS (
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
      return `updated_at ${direction}, title COLLATE NOCASE ASC, item_kind ASC, item_id ASC`;
    case "name":
      return `title COLLATE NOCASE ${direction}, updated_at DESC, item_kind ASC, item_id ASC`;
    case "type":
      return `type_sort COLLATE NOCASE ${direction}, title COLLATE NOCASE ASC, item_kind ASC, item_id ASC`;
    case "relevance":
      // Folders ('container') sort ahead of documents ('document') within each
      // match tier so BM25 scores from the two separate FTS5 tables are never
      // compared against each other.
      return "match_tier ASC, item_kind ASC, rank_score ASC, updated_at DESC, title COLLATE NOCASE ASC, item_id ASC";
  }
}

export function buildPendingStateCtesSql(params: {
  readonly includeContainers: boolean;
  readonly includeDocuments: boolean;
}): string {
  const parts: string[] = [];
  if (params.includeDocuments) {
    parts.push(getContainerContentsDocumentPendingStateCtes());
  }
  if (params.includeContainers) {
    parts.push(getContainerContentsContainerPendingStateCtes());
  }
  return parts.join(",\n");
}

function buildMatchedItemsCteSql(params: {
  readonly includeContainers: boolean;
  readonly includeDocuments: boolean;
  readonly matchAll: boolean;
}): string {
  const branches: string[] = [];
  if (params.includeDocuments) {
    branches.push(
      params.matchAll
        ? `
      SELECT
        'document' AS item_kind,
        d.local_id AS item_id,
        sd.container_id AS container_id,
        d.document_id AS document_id,
        sd.linked_container_count AS linked_container_count,
        d.document_kind AS document_kind,
        d.document_kind AS type_sort,
        d.icon AS icon,
        d.title AS title,
        d.updated_at AS updated_at,
        NULL AS search_rowid,
        0 AS match_tier,
        0.0 AS rank_score
      FROM scoped_documents sd
      INNER JOIN document_projection d ON d.local_id = sd.local_id
      WHERE ${hydratedProjectionSql("d.local_id", "documents")}
    `
        : `
      SELECT
        'document' AS item_kind,
        d.local_id AS item_id,
        sd.container_id AS container_id,
        d.document_id AS document_id,
        sd.linked_container_count AS linked_container_count,
        d.document_kind AS document_kind,
        d.document_kind AS type_sort,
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
    `,
    );
  }
  if (params.includeContainers) {
    branches.push(
      params.matchAll
        ? `
      SELECT
        'container' AS item_kind,
        c.id AS item_id,
        c.parent_id AS container_id,
        NULL AS document_id,
        1 AS linked_container_count,
        NULL AS document_kind,
        'folder' AS type_sort,
        c.icon AS icon,
        ${getContainerDisplayNameSql("c")} AS title,
        COALESCE(c.server_updated_at, c.local_updated_at) AS updated_at,
        NULL AS search_rowid,
        0 AS match_tier,
        0.0 AS rank_score
      FROM searchable_containers sc
      INNER JOIN containers c ON c.id = sc.id
    `
        : `
      SELECT
        'container' AS item_kind,
        c.id AS item_id,
        c.parent_id AS container_id,
        NULL AS document_id,
        1 AS linked_container_count,
        NULL AS document_kind,
        'folder' AS type_sort,
        c.icon AS icon,
        ${getContainerDisplayNameSql("c")} AS title,
        COALESCE(c.server_updated_at, c.local_updated_at) AS updated_at,
        NULL AS search_rowid,
        chm.match_tier AS match_tier,
        chm.rank_score AS rank_score
      FROM container_hybrid_matches chm
      INNER JOIN "${CONTAINER_SEARCH_CONTENT_TABLE}" cs ON cs.search_rowid = chm.search_rowid
      INNER JOIN searchable_containers sc ON sc.id = cs.container_id
      INNER JOIN containers c ON c.id = sc.id
    `,
    );
  }
  return `
    matched_items AS NOT MATERIALIZED (
      ${branches.join("\n      UNION ALL\n")}
    )
  `;
}

export type SharedSearchMatchMode =
  | { readonly matchAll: true; readonly parsed?: undefined }
  | { readonly matchAll: false; readonly parsed: ParsedHybridSearchQuery };

export function buildSharedSearchCtes(
  params: {
    readonly candidates: {
      readonly bind: (string | number)[];
      readonly ctesSql: string;
    };
    readonly includeContainers: boolean;
    readonly includeDocuments: boolean;
  } & SharedSearchMatchMode,
): { readonly bind: (string | number)[]; readonly ctesSql: string } {
  const cteParts = [params.candidates.ctesSql];
  const bind: (string | number)[] = [...params.candidates.bind];

  if (!params.matchAll) {
    if (params.includeDocuments) {
      const documentMatches = buildHybridMatchesCte(
        params.parsed,
        DOCUMENT_SEARCH_FTS_INDEX,
      );
      cteParts.push(documentMatches.cteSql);
      bind.push(...documentMatches.bind);
    }
    if (params.includeContainers) {
      const containerMatches = buildHybridMatchesCte(
        params.parsed,
        CONTAINER_SEARCH_FTS_INDEX,
      );
      cteParts.push(containerMatches.cteSql);
      bind.push(...containerMatches.bind);
    }
  }
  cteParts.push(
    buildMatchedItemsCteSql({
      includeContainers: params.includeContainers,
      includeDocuments: params.includeDocuments,
      matchAll: params.matchAll,
    }),
  );

  return {
    bind,
    ctesSql: `WITH RECURSIVE\n${cteParts.join(",\n")}`,
  };
}

export function buildMatchedItemsDetailSelectSql(params: {
  readonly containerIdFilter?: string | undefined;
  readonly documentIdFilter?: string | undefined;
  readonly includeContainers: boolean;
  readonly includeDocuments: boolean;
  readonly includeTotalCount?: boolean | undefined;
  readonly matchAll?: boolean | undefined;
  readonly sourceCte: "matched_items" | "paged_matches";
}): string {
  const totalCountColumn = params.includeTotalCount
    ? ",\n    (SELECT total_count FROM matched_total) AS total_count"
    : "";
  const branches: string[] = [];

  if (params.includeDocuments) {
    const filterSql = params.documentIdFilter
      ? ` AND m.item_id IN (${params.documentIdFilter})`
      : "";
    const contentJoinSql = params.matchAll
      ? `LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" sc
        ON sc.local_id = m.item_id`
      : `INNER JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" sc
        ON sc.search_rowid = m.search_rowid`;
    const structuredTextSql = params.matchAll
      ? "COALESCE(sc.structured_text, '')"
      : "sc.structured_text";
    const attachmentTextSql = params.matchAll
      ? "COALESCE(sc.attachment_text, '')"
      : "sc.attachment_text";
    const bodyTextSql = params.matchAll
      ? "COALESCE(sc.body_text, '')"
      : "sc.body_text";
    branches.push(`
      SELECT
        m.item_kind AS item_kind,
        m.item_id AS item_id,
        m.container_id AS container_id,
        m.document_id AS document_id,
        m.linked_container_count AS linked_container_count,
        m.document_kind AS document_kind,
        m.type_sort AS type_sort,
        m.icon AS icon,
        ${documentAvatarColumnSql("m.item_id")},
        m.title AS title,
        m.updated_at AS updated_at,
        ${structuredTextSql} AS structured_text,
        ${attachmentTextSql} AS attachment_text,
        ${bodyTextSql} AS body_text,
        NULL AS metadata_document_id,
        NULL AS local_updated_at,
        NULL AS server_created_at,
        NULL AS server_updated_at,
        m.match_tier AS match_tier,
        m.rank_score AS rank_score${totalCountColumn},
        ${DOCUMENT_SYNC_STATE_COLUMNS_SQL}
      FROM ${params.sourceCte} m
      ${contentJoinSql}
      ${getDocumentPendingStateJoinsSql("m.item_id")}
      WHERE m.item_kind = 'document'${filterSql}
    `);
  }

  if (params.includeContainers) {
    const filterSql = params.containerIdFilter
      ? ` AND m.item_id IN (${params.containerIdFilter})`
      : "";
    branches.push(`
      SELECT
        m.item_kind AS item_kind,
        m.item_id AS item_id,
        m.container_id AS container_id,
        NULL AS document_id,
        1 AS linked_container_count,
        NULL AS document_kind,
        m.type_sort AS type_sort,
        m.icon AS icon,
        NULL AS avatar,
        m.title AS title,
        m.updated_at AS updated_at,
        '' AS structured_text,
        '' AS attachment_text,
        '' AS body_text,
        c.metadata_document_id AS metadata_document_id,
        c.local_updated_at AS local_updated_at,
        c.server_created_at AS server_created_at,
        c.server_updated_at AS server_updated_at,
        m.match_tier AS match_tier,
        m.rank_score AS rank_score${totalCountColumn},
        ${CONTAINER_SYNC_STATE_COLUMNS_SQL}
      FROM ${params.sourceCte} m
      INNER JOIN containers c
        ON c.id = m.item_id
      ${getContainerPendingStateJoinsSql("m.item_id")}
      WHERE m.item_kind = 'container'${filterSql}
    `);
  }

  return branches.join("\nUNION ALL\n");
}
