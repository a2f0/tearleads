import { CREATE_INTENT_HOLD_KINDS } from "../../../data/containers/shared/createIntentHoldMachine";
import {
  readRowNonEmptyString,
  readRowNumber,
} from "../../../data/sqlite/rows/sqlRowReaders";
import { LOCAL_INTENT_LANES } from "../../../data/sqlite/schema";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  getContainerDisplayNameSql,
  getContainerOrganizationAttributionSql,
} from "../documentQueries/sql";
import type {
  PendingWriteCandidate,
  PendingWriteCandidateInclusion,
} from "./aggregation";
import { resolvePendingWriteRefusalCode } from "./pendingWriteRefusalCode";

const CONTAINER_DISPLAY_NAME_SQL = getContainerDisplayNameSql("container");
const DOCUMENT_ORGANIZATION_SQL = getContainerOrganizationAttributionSql({
  containerAlias: "container",
  projectionAlias: "projection",
});

const KNOWN_CREATE_HOLD_KINDS_SQL = `intent.hold_kind IN (${Object.values(
  CREATE_INTENT_HOLD_KINDS,
)
  .map((kind) => `'${kind}'`)
  .join(", ")})`;

const PENDING_WRITE_SOURCE_SQL = `
  WITH pending_update_groups AS (
    SELECT
      app_kind,
      local_id,
      COUNT(*) AS operation_count,
      MIN(created_at) AS created_at,
      MAX(created_at) AS updated_at
    FROM document_history_updates
    WHERE update_id IS NOT NULL
    GROUP BY app_kind, local_id
  )
  SELECT
    'document' AS object_kind,
    NULL AS namespace,
    updates.local_id AS local_id,
    stored.document_id AS remote_id,
    projection.title AS name,
    projection.container_id AS container_id,
    ${DOCUMENT_ORGANIZATION_SQL} AS organization_id,
    'update' AS operation_kind,
    updates.operation_count AS operation_count,
    0 AS byte_length,
    updates.created_at AS created_at,
    updates.updated_at AS updated_at,
    NULL AS target_container_id,
    CASE WHEN stored.sync_failure_code = 'remotely_purged' THEN 'blocked' ELSE 'pending' END AS operation_status,
    NULL AS hold_kind,
    stored.sync_failure_code AS failure_code, NULL AS intent_sync_status,
    stored.sync_failure_message AS last_error,
    stored.sync_failure_attempted_at AS last_attempted_at,
    'always' AS inclusion
  FROM pending_update_groups updates
  LEFT JOIN documents stored
    ON stored.app_kind = 'documents'
    AND stored.local_id = updates.local_id
  LEFT JOIN document_projection projection
    ON projection.local_id = updates.local_id
  LEFT JOIN containers container
    ON container.id = projection.container_id
  WHERE updates.app_kind = 'documents'

  UNION ALL

  -- Failure-only surface (edge-case row 13): a refused read-only
  -- revalidation records a durable failure row with NO pending work, so
  -- without this branch the refusal would never reach the queue view. The
  -- 'unless-item-covered' inclusion keeps it out whenever the document
  -- already has real operations — those candidates carry the same failure
  -- message through their own joins.
  SELECT
    'document' AS object_kind,
    NULL AS namespace,
    stored.local_id AS local_id,
    stored.document_id AS remote_id,
    projection.title AS name,
    projection.container_id AS container_id,
    ${DOCUMENT_ORGANIZATION_SQL} AS organization_id,
    'revalidation' AS operation_kind,
    0 AS operation_count,
    0 AS byte_length,
    stored.sync_failure_attempted_at AS created_at,
    stored.sync_failure_attempted_at AS updated_at,
    NULL AS target_container_id,
    CASE WHEN stored.sync_failure_code = 'remotely_purged' THEN 'blocked' ELSE 'pending' END AS operation_status,
    NULL AS hold_kind,
    stored.sync_failure_code AS failure_code, NULL AS intent_sync_status,
    stored.sync_failure_message AS last_error,
    stored.sync_failure_attempted_at AS last_attempted_at,
    'unless-item-covered' AS inclusion
  FROM documents stored
  LEFT JOIN document_projection projection
    ON projection.local_id = stored.local_id
  LEFT JOIN containers container
    ON container.id = projection.container_id
  WHERE stored.app_kind = 'documents'
    AND stored.sync_failure_message IS NOT NULL

  UNION ALL

  SELECT
    'container' AS object_kind,
    NULL AS namespace,
    updates.local_id AS local_id,
    CASE WHEN container.server_created_at IS NULL THEN NULL ELSE container.id END AS remote_id,
    ${CONTAINER_DISPLAY_NAME_SQL} AS name,
    container.id AS container_id,
    NULLIF(container.organization_id, '') AS organization_id,
    'update' AS operation_kind,
    updates.operation_count AS operation_count,
    0 AS byte_length,
    updates.created_at AS created_at,
    updates.updated_at AS updated_at,
    NULL AS target_container_id,
    'pending' AS operation_status,
    NULL AS hold_kind,
    metadata.sync_failure_code AS failure_code, NULL AS intent_sync_status,
    metadata.sync_failure_message AS last_error,
    metadata.sync_failure_attempted_at AS last_attempted_at,
    'always' AS inclusion
  FROM pending_update_groups updates
  LEFT JOIN containers container ON container.id = updates.local_id
  LEFT JOIN documents metadata
    ON metadata.app_kind = 'container-metadata'
    AND metadata.local_id = updates.local_id
  WHERE updates.app_kind = 'container-metadata'
    -- Dormant retained metadata (container tombstoned access_revoked, row 4)
    -- has no containers row; keep it unsurfaced until rehydration re-attaches
    -- the container, or it renders as an anonymous phantom item.
    AND container.id IS NOT NULL

  UNION ALL

  -- An incoming metadata quarantine can exist without outbound updates. Keep
  -- it visible as a zero-operation diagnostic while the container is live;
  -- dormant retained metadata stays hidden until rehydration re-attaches it.
  SELECT
    'container' AS object_kind,
    NULL AS namespace,
    metadata.local_id AS local_id,
    CASE WHEN container.server_created_at IS NULL THEN NULL ELSE container.id END AS remote_id,
    ${CONTAINER_DISPLAY_NAME_SQL} AS name,
    container.id AS container_id,
    NULLIF(container.organization_id, '') AS organization_id,
    'revalidation' AS operation_kind,
    0 AS operation_count,
    0 AS byte_length,
    metadata.sync_failure_attempted_at AS created_at,
    metadata.sync_failure_attempted_at AS updated_at,
    NULL AS target_container_id,
    'pending' AS operation_status,
    NULL AS hold_kind,
    metadata.sync_failure_code AS failure_code, NULL AS intent_sync_status,
    metadata.sync_failure_message AS last_error,
    metadata.sync_failure_attempted_at AS last_attempted_at,
    'unless-item-covered' AS inclusion
  FROM documents metadata
  JOIN containers container ON container.id = metadata.local_id
  WHERE metadata.app_kind = 'container-metadata'
    AND metadata.sync_failure_message IS NOT NULL

  UNION ALL

  SELECT
    'unknown' AS object_kind,
    updates.app_kind AS namespace,
    updates.local_id AS local_id,
    stored.document_id AS remote_id,
    NULL AS name,
    NULL AS container_id,
    NULL AS organization_id,
    'update' AS operation_kind,
    updates.operation_count AS operation_count,
    0 AS byte_length,
    updates.created_at AS created_at,
    updates.updated_at AS updated_at,
    NULL AS target_container_id,
    CASE WHEN stored.sync_failure_code = 'remotely_purged' THEN 'blocked' ELSE 'pending' END AS operation_status,
    NULL AS hold_kind,
    stored.sync_failure_code AS failure_code, NULL AS intent_sync_status,
    stored.sync_failure_message AS last_error,
    stored.sync_failure_attempted_at AS last_attempted_at,
    'always' AS inclusion
  FROM pending_update_groups updates
  LEFT JOIN documents stored
    ON stored.app_kind = updates.app_kind
    AND stored.local_id = updates.local_id
  WHERE updates.app_kind NOT IN ('documents', 'container-metadata')

  UNION ALL

  SELECT
    'document' AS object_kind,
    NULL AS namespace,
    attachment.local_id AS local_id,
    stored.document_id AS remote_id,
    projection.title AS name,
    projection.container_id AS container_id,
    ${DOCUMENT_ORGANIZATION_SQL} AS organization_id,
    'attachment' AS operation_kind,
    COUNT(*) AS operation_count,
    COALESCE(SUM(attachment.byte_length), 0) AS byte_length,
    MIN(attachment.created_at) AS created_at,
    MAX(attachment.created_at) AS updated_at,
    NULL AS target_container_id,
    CASE WHEN stored.sync_failure_code = 'remotely_purged' THEN 'blocked' ELSE 'pending' END AS operation_status,
    NULL AS hold_kind,
    stored.sync_failure_code AS failure_code, NULL AS intent_sync_status,
    stored.sync_failure_message AS last_error,
    stored.sync_failure_attempted_at AS last_attempted_at,
    'always' AS inclusion
  FROM document_pending_attachments attachment
  LEFT JOIN documents stored
    ON stored.app_kind = 'documents'
    AND stored.local_id = attachment.local_id
  LEFT JOIN document_projection projection
    ON projection.local_id = attachment.local_id
  LEFT JOIN containers container
    ON container.id = projection.container_id
  GROUP BY attachment.local_id

  UNION ALL

  SELECT
    'container' AS object_kind,
    NULL AS namespace,
    intent.subject_id AS local_id,
    COALESCE(intent.remote_container_id, CASE WHEN container.server_created_at IS NULL THEN NULL ELSE container.id END) AS remote_id,
    ${CONTAINER_DISPLAY_NAME_SQL} AS name,
    intent.subject_id AS container_id,
    NULLIF(container.organization_id, '') AS organization_id,
    'create' AS operation_kind,
    1 AS operation_count,
    0 AS byte_length,
    intent.created_at AS created_at,
    intent.updated_at AS updated_at,
    intent.target_container_id AS target_container_id,
    CASE WHEN ${KNOWN_CREATE_HOLD_KINDS_SQL} OR intent.failure_code = 'foreign_container_create' THEN 'blocked' ELSE 'pending' END AS operation_status,
    CASE WHEN ${KNOWN_CREATE_HOLD_KINDS_SQL} THEN intent.hold_kind ELSE NULL END AS hold_kind,
    intent.failure_code AS failure_code, intent.sync_status AS intent_sync_status,
    intent.last_error AS last_error,
    intent.last_attempted_at AS last_attempted_at,
    'always' AS inclusion
  FROM local_intents intent
  LEFT JOIN containers container ON container.id = intent.subject_id
  WHERE intent.lane = '${LOCAL_INTENT_LANES.containerCreate}'
    AND intent.intent_type = 'container.create'
    AND intent.sync_status = 'pending'

  UNION ALL

  SELECT
    'container' AS object_kind,
    NULL AS namespace,
    intent.subject_id AS local_id,
    CASE WHEN container.server_created_at IS NULL THEN NULL ELSE container.id END AS remote_id,
    ${CONTAINER_DISPLAY_NAME_SQL} AS name,
    intent.subject_id AS container_id,
    NULLIF(container.organization_id, '') AS organization_id,
    'move' AS operation_kind,
    1 AS operation_count,
    0 AS byte_length,
    intent.created_at AS created_at,
    intent.updated_at AS updated_at,
    intent.target_container_id AS target_container_id,
    CASE WHEN intent.sync_status = 'blocked' THEN 'blocked' ELSE 'pending' END AS operation_status,
    NULL AS hold_kind,
    intent.failure_code AS failure_code, intent.sync_status AS intent_sync_status,
    intent.last_error AS last_error,
    intent.last_attempted_at AS last_attempted_at,
    'always' AS inclusion
  FROM local_intents intent
  LEFT JOIN containers container ON container.id = intent.subject_id
  WHERE intent.lane = '${LOCAL_INTENT_LANES.containerMove}'
    AND intent.intent_type = 'container.move'

  UNION ALL

  SELECT
    'document' AS object_kind,
    NULL AS namespace,
    intent.local_id AS local_id,
    intent.subject_id AS remote_id,
    projection.title AS name,
    COALESCE(projection.container_id, intent.target_container_id) AS container_id,
    ${DOCUMENT_ORGANIZATION_SQL} AS organization_id,
    'move' AS operation_kind,
    1 AS operation_count,
    0 AS byte_length,
    intent.created_at AS created_at,
    intent.updated_at AS updated_at,
    intent.target_container_id AS target_container_id,
    CASE WHEN intent.sync_status IN ('blocked', 'unavailable') THEN 'blocked' ELSE 'pending' END AS operation_status,
    NULL AS hold_kind,
    COALESCE(NULLIF(intent.failure_code, ''), stored.sync_failure_code) AS failure_code, intent.sync_status AS intent_sync_status,
    COALESCE(NULLIF(intent.last_error, ''), stored.sync_failure_message) AS last_error,
    COALESCE(intent.last_attempted_at, stored.sync_failure_attempted_at) AS last_attempted_at,
    'always' AS inclusion
  FROM local_intents intent
  LEFT JOIN documents stored
    ON stored.app_kind = 'documents'
    AND stored.local_id = intent.local_id
  LEFT JOIN document_projection projection
    ON projection.local_id = intent.local_id
  LEFT JOIN containers container
    ON container.id = COALESCE(projection.container_id, intent.target_container_id)
  WHERE intent.lane = '${LOCAL_INTENT_LANES.documentPlacement}'
    AND intent.intent_type IN ('document.move', 'document.link')

  UNION ALL

  SELECT
    'document' AS object_kind,
    NULL AS namespace,
    stored.local_id AS local_id,
    NULL AS remote_id,
    projection.title AS name,
    projection.container_id AS container_id,
    ${DOCUMENT_ORGANIZATION_SQL} AS organization_id,
    'create' AS operation_kind,
    1 AS operation_count,
    0 AS byte_length,
    stored.updated_at AS created_at,
    stored.updated_at AS updated_at,
    projection.container_id AS target_container_id,
    'pending' AS operation_status,
    NULL AS hold_kind,
    stored.sync_failure_code AS failure_code, NULL AS intent_sync_status,
    stored.sync_failure_message AS last_error,
    stored.sync_failure_attempted_at AS last_attempted_at,
    'unless-operation-covered' AS inclusion
  FROM documents stored
  LEFT JOIN document_projection projection
    ON projection.local_id = stored.local_id
  LEFT JOIN containers container
    ON container.id = projection.container_id
  WHERE stored.app_kind = 'documents'
    AND stored.document_id IS NULL

  UNION ALL

  SELECT
    'container' AS object_kind,
    NULL AS namespace,
    container.id AS local_id,
    CASE WHEN container.server_created_at IS NULL THEN NULL ELSE container.id END AS remote_id,
    ${CONTAINER_DISPLAY_NAME_SQL} AS name,
    container.id AS container_id,
    NULLIF(container.organization_id, '') AS organization_id,
    'create' AS operation_kind,
    1 AS operation_count,
    0 AS byte_length,
    container.local_created_at AS created_at,
    container.local_updated_at AS updated_at,
    container.parent_id AS target_container_id,
    'pending' AS operation_status,
    NULL AS hold_kind,
    NULL AS failure_code, NULL AS intent_sync_status,
    NULL AS last_error,
    NULL AS last_attempted_at,
    'unless-operation-covered' AS inclusion
  FROM containers container
  LEFT JOIN documents metadata
    ON metadata.app_kind = 'container-metadata'
    AND metadata.local_id = container.id
  WHERE container.server_created_at IS NULL
    OR container.metadata_document_id IS NULL
    OR metadata.document_id IS NULL

  UNION ALL

  SELECT
    'container' AS object_kind,
    NULL AS namespace,
    container.id AS local_id,
    CASE WHEN container.server_created_at IS NULL THEN NULL ELSE container.id END AS remote_id,
    ${CONTAINER_DISPLAY_NAME_SQL} AS name,
    container.id AS container_id,
    NULLIF(container.organization_id, '') AS organization_id,
    'update' AS operation_kind,
    1 AS operation_count,
    0 AS byte_length,
    NULL AS created_at,
    container.local_updated_at AS updated_at,
    NULL AS target_container_id,
    'pending' AS operation_status,
    NULL AS hold_kind,
    NULL AS failure_code, NULL AS intent_sync_status,
    NULL AS last_error,
    NULL AS last_attempted_at,
    'unless-item-covered' AS inclusion
  FROM containers container
  WHERE container.local_updated_at IS NOT NULL
    AND (
      container.server_updated_at IS NULL
      OR container.local_updated_at > container.server_updated_at
    )
`;

function mapPendingWriteSourceRow(
  row: Record<string, unknown>,
): PendingWriteCandidate | null {
  const localId = readRowNonEmptyString(row, "local_id");
  const operationKind = readRowNonEmptyString(row, "operation_kind");
  if (
    !localId ||
    (operationKind !== "attachment" &&
      operationKind !== "create" &&
      operationKind !== "move" &&
      operationKind !== "revalidation" &&
      operationKind !== "update")
  ) {
    return null;
  }
  const rawObjectKind = readRowNonEmptyString(row, "object_kind");
  const objectKind =
    rawObjectKind === "container" || rawObjectKind === "document"
      ? rawObjectKind
      : "unknown";
  const rawInclusion = readRowNonEmptyString(row, "inclusion");
  const inclusion: PendingWriteCandidateInclusion =
    rawInclusion === "unless-item-covered" ||
    rawInclusion === "unless-operation-covered"
      ? rawInclusion
      : "always";

  const lastError = readRowNonEmptyString(row, "last_error");
  const refusalCode = resolvePendingWriteRefusalCode({
    failureCode: readRowNonEmptyString(row, "failure_code"),
    holdKind: readRowNonEmptyString(row, "hold_kind"),
    intentSyncStatus: readRowNonEmptyString(row, "intent_sync_status"),
    lastError,
    operationKind,
  });

  return {
    byteLength: readRowNumber(row, "byte_length"),
    containerId: readRowNonEmptyString(row, "container_id"),
    // Diagnostic-only revalidation items carry NO local operations; clamping
    // them to 1 would falsely report pending local data.
    count:
      operationKind === "revalidation"
        ? 0
        : Math.max(1, readRowNumber(row, "operation_count")),
    createdAt: readRowNonEmptyString(row, "created_at"),
    inclusion,
    kind: operationKind,
    lastAttemptedAt: readRowNonEmptyString(row, "last_attempted_at"),
    lastError,
    localId,
    name: readRowNonEmptyString(row, "name"),
    namespace: readRowNonEmptyString(row, "namespace"),
    objectKind,
    organizationId: readRowNonEmptyString(row, "organization_id"),
    refusalCode,
    remoteId: readRowNonEmptyString(row, "remote_id"),
    status:
      readRowNonEmptyString(row, "operation_status") === "blocked"
        ? "blocked"
        : "pending",
    targetContainerId: readRowNonEmptyString(row, "target_container_id"),
    updatedAt: readRowNonEmptyString(row, "updated_at"),
  };
}

export async function listPersistedPendingWriteCandidates(
  execSql: ExecSql,
): Promise<PendingWriteCandidate[]> {
  const rows = await execSql(PENDING_WRITE_SOURCE_SQL);
  return rows.flatMap((row) => {
    const candidate = mapPendingWriteSourceRow(row);
    return candidate ? [candidate] : [];
  });
}
