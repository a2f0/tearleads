import { CREATE_INTENT_HOLD_KINDS } from "../../../data/containers/shared/createIntentHoldMachine";
import { LOCAL_INTENT_LANES } from "../../../data/sqlite/schema";
import { INTENT_SYNC_STATUS_FALLBACK_REFUSAL_CODES } from "../../../data/sync/syncAttention";

const KNOWN_CREATE_HOLD_KINDS_SQL = Object.values(CREATE_INTENT_HOLD_KINDS)
  .map((kind) => `'${kind}'`)
  .join(", ");

function intentSyncStatusFallbackCaseSql(statusExpr: string): string {
  const branches = Object.entries(INTENT_SYNC_STATUS_FALLBACK_REFUSAL_CODES)
    .map(([status, code]) => `WHEN '${status}' THEN '${code}'`)
    .join(" ");
  return `CASE ${statusExpr} ${branches} ELSE NULL END`;
}

export function intentSyncStatusRankCaseSql(statusExpr: string): string {
  return `CASE ${statusExpr} WHEN 'unavailable' THEN 0 WHEN 'blocked' THEN 1 WHEN 'denied' THEN 2 ELSE 3 END`;
}

export function intentHasLastErrorRankCaseSql(lastErrorExpr: string): string {
  return `CASE WHEN ${lastErrorExpr} IS NOT NULL AND ${lastErrorExpr} != '' THEN 0 ELSE 1 END`;
}

export function getContainerContentsDocumentPendingStateCtes(): string {
  return `
    document_pending_update_counts AS (
      SELECT
        local_id,
        COUNT(*) AS pending_update_count
      FROM document_history_updates
      WHERE app_kind = 'documents' AND update_id IS NOT NULL
      GROUP BY local_id
    ),
    document_pending_attachment_counts AS (
      SELECT
        local_id,
        COUNT(*) AS pending_attachment_count,
        COALESCE(SUM(byte_length), 0) AS pending_attachment_bytes
      FROM document_pending_attachments
      GROUP BY local_id
    ),
    document_placement_intent_ranked AS (
      SELECT
        local_id,
        last_error,
        failure_code,
        sync_status,
        CASE WHEN sync_status IN ('blocked', 'unavailable') THEN 1 ELSE 0 END AS is_blocked,
        ROW_NUMBER() OVER (
          PARTITION BY local_id
          ORDER BY
            ${intentSyncStatusRankCaseSql("sync_status")} ASC,
            ${intentHasLastErrorRankCaseSql("last_error")} ASC,
            updated_at DESC,
            id DESC
        ) AS rn
      FROM local_intents
      WHERE lane = '${LOCAL_INTENT_LANES.documentPlacement}'
        AND intent_type IN ('document.move', 'document.link')
        AND local_id IS NOT NULL
    ),
    document_placement_intent_state AS (
      SELECT
        local_id,
        last_error,
        failure_code,
        sync_status,
        is_blocked,
        1 AS has_intent
      FROM document_placement_intent_ranked
      WHERE rn = 1
    )
  `;
}

export function getDocumentPendingStateJoinsSql(
  localIdExpr = "d.local_id",
): string {
  return `
    LEFT JOIN document_pending_update_counts document_updates
      ON document_updates.local_id = ${localIdExpr}
    LEFT JOIN document_pending_attachment_counts document_attachments
      ON document_attachments.local_id = ${localIdExpr}
    LEFT JOIN documents stored_document
      ON stored_document.app_kind = 'documents'
      AND stored_document.local_id = ${localIdExpr}
    LEFT JOIN document_placement_intent_state placement_intent
      ON placement_intent.local_id = ${localIdExpr}
  `;
}

export const DOCUMENT_PENDING_STATE_JOINS_SQL =
  getDocumentPendingStateJoinsSql("d.local_id");

const PLACEMENT_INTENT_HAS_FAILURE_SIGNAL_SQL = `(
  NULLIF(placement_intent.failure_code, '') IS NOT NULL
  OR ${intentSyncStatusFallbackCaseSql("placement_intent.sync_status")} IS NOT NULL
  OR NULLIF(placement_intent.last_error, '') IS NOT NULL
)`;

export const DOCUMENT_SYNC_STATE_COLUMNS_SQL = `
    COALESCE(document_updates.pending_update_count, 0) AS pending_update_count,
    COALESCE(document_attachments.pending_attachment_count, 0) AS pending_attachment_count,
    COALESCE(document_attachments.pending_attachment_bytes, 0) AS pending_attachment_bytes,
    CASE
      WHEN ${PLACEMENT_INTENT_HAS_FAILURE_SIGNAL_SQL}
      THEN NULLIF(placement_intent.last_error, '')
      ELSE stored_document.sync_failure_message
    END AS sync_last_error,
    CASE
      WHEN ${PLACEMENT_INTENT_HAS_FAILURE_SIGNAL_SQL}
      THEN COALESCE(
        NULLIF(placement_intent.failure_code, ''),
        ${intentSyncStatusFallbackCaseSql("placement_intent.sync_status")}
      )
      ELSE stored_document.sync_failure_code
    END AS sync_refusal_code,
    CASE
      WHEN COALESCE(placement_intent.is_blocked, 0) = 1
        OR stored_document.sync_failure_code = 'remotely_purged'
      THEN 1
      ELSE 0
    END AS sync_blocked,
    COALESCE(placement_intent.has_intent, 0) AS has_pending_intent
`;

export function getContainerContentsContainerPendingStateCtes(): string {
  return `
    container_metadata_pending_update_counts AS (
      SELECT
        local_id,
        COUNT(*) AS pending_update_count
      FROM document_history_updates
      WHERE app_kind = 'container-metadata' AND update_id IS NOT NULL
      GROUP BY local_id
    ),
    pending_container_create_intents_ranked AS (
      SELECT
        subject_id AS container_id,
        last_error,
        failure_code,
        hold_kind,
        ROW_NUMBER() OVER (
          PARTITION BY subject_id
          ORDER BY
            CASE WHEN hold_kind IN (${KNOWN_CREATE_HOLD_KINDS_SQL}) OR failure_code = 'foreign_container_create' THEN 0 ELSE 1 END ASC,
            CASE WHEN last_error IS NOT NULL AND last_error != '' THEN 0 ELSE 1 END ASC,
            updated_at DESC,
            id DESC
        ) AS rn
      FROM local_intents
      WHERE lane = '${LOCAL_INTENT_LANES.containerCreate}'
        AND intent_type = 'container.create'
        AND sync_status = 'pending'
    ),
    pending_container_create_intents AS (
      SELECT container_id, last_error, failure_code, hold_kind
      FROM pending_container_create_intents_ranked
      WHERE rn = 1
    ),
    pending_container_move_intents_ranked AS (
      SELECT
        subject_id AS container_id,
        last_error,
        failure_code,
        sync_status,
        CASE WHEN sync_status = 'blocked' THEN 1 ELSE 0 END AS is_blocked,
        ROW_NUMBER() OVER (
          PARTITION BY subject_id
          ORDER BY
            ${intentSyncStatusRankCaseSql("sync_status")} ASC,
            ${intentHasLastErrorRankCaseSql("last_error")} ASC,
            updated_at DESC,
            id DESC
        ) AS rn
      FROM local_intents
      WHERE lane = '${LOCAL_INTENT_LANES.containerMove}'
        AND intent_type = 'container.move'
    ),
    pending_container_move_intents AS (
      SELECT container_id, last_error, failure_code, sync_status, is_blocked
      FROM pending_container_move_intents_ranked
      WHERE rn = 1
    )
  `;
}

export function getContainerPendingStateJoinsSql(
  containerIdExpr = "c.id",
): string {
  return `
    LEFT JOIN container_metadata_pending_update_counts container_updates
      ON container_updates.local_id = ${containerIdExpr}
    LEFT JOIN documents container_metadata
      ON container_metadata.app_kind = 'container-metadata'
      AND container_metadata.local_id = ${containerIdExpr}
    LEFT JOIN pending_container_create_intents create_intent
      ON create_intent.container_id = ${containerIdExpr}
    LEFT JOIN pending_container_move_intents move_intent
      ON move_intent.container_id = ${containerIdExpr}
  `;
}

export const CONTAINER_SYNC_STATE_COLUMNS_SQL = `
    COALESCE(container_updates.pending_update_count, 0) AS pending_update_count,
    0 AS pending_attachment_count,
    0 AS pending_attachment_bytes,
    CASE
      WHEN create_intent.hold_kind IN (${KNOWN_CREATE_HOLD_KINDS_SQL})
        OR NULLIF(create_intent.failure_code, '') IS NOT NULL
        OR NULLIF(create_intent.last_error, '') IS NOT NULL
      THEN NULLIF(create_intent.last_error, '')
      WHEN NULLIF(move_intent.failure_code, '') IS NOT NULL
        OR ${intentSyncStatusFallbackCaseSql("move_intent.sync_status")} IS NOT NULL
        OR NULLIF(move_intent.last_error, '') IS NOT NULL
      THEN NULLIF(move_intent.last_error, '')
      ELSE container_metadata.sync_failure_message
    END AS sync_last_error,
    CASE
      WHEN create_intent.hold_kind IN (${KNOWN_CREATE_HOLD_KINDS_SQL})
        OR NULLIF(create_intent.failure_code, '') IS NOT NULL
        OR NULLIF(create_intent.last_error, '') IS NOT NULL
      THEN COALESCE(
        CASE
          WHEN create_intent.hold_kind IN (${KNOWN_CREATE_HOLD_KINDS_SQL})
          THEN create_intent.hold_kind
          ELSE NULL
        END,
        NULLIF(create_intent.failure_code, '')
      )
      WHEN NULLIF(move_intent.failure_code, '') IS NOT NULL
        OR ${intentSyncStatusFallbackCaseSql("move_intent.sync_status")} IS NOT NULL
        OR NULLIF(move_intent.last_error, '') IS NOT NULL
      THEN COALESCE(
        NULLIF(move_intent.failure_code, ''),
        ${intentSyncStatusFallbackCaseSql("move_intent.sync_status")}
      )
      ELSE container_metadata.sync_failure_code
    END AS sync_refusal_code,
    CASE
      WHEN create_intent.hold_kind IN (${KNOWN_CREATE_HOLD_KINDS_SQL})
        OR create_intent.failure_code = 'foreign_container_create'
        OR COALESCE(move_intent.is_blocked, 0) = 1
      THEN 1
      ELSE 0
    END AS sync_blocked,
    CASE
      WHEN create_intent.container_id IS NOT NULL OR move_intent.container_id IS NOT NULL
      THEN 1
      ELSE 0
    END AS has_pending_intent
`;
