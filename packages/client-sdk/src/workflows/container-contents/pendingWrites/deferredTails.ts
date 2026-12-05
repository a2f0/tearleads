import { mergeVersionVectors, satisfiesVersionVector } from "@tearleads/loro";
import { readRowNonEmptyString } from "../../../data/sqlite/rows/sqlRowReaders";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  getContainerDisplayNameSql,
  getContainerOrganizationAttributionSql,
} from "../documentQueries/sql";
import type { PendingWriteCandidate } from "./aggregation";
import { resolvePendingWriteRefusalCode } from "./pendingWriteRefusalCode";
import type { PendingWriteQueueObjectKind } from "./pendingWritesTypes";

// Deliberately never loads document content: the diagnostic listing runs
// repeatedly while sync drains, and materializing every content blob would
// make the scan O(total document content). `snapshot_end_version` is the
// write-time-derived end version vector of the persisted content.
const DEFERRED_TAIL_CANDIDATE_SQL = `
  SELECT
    stored.app_kind AS app_kind,
    stored.local_id AS local_id,
    stored.document_id AS stored_remote_id,
    stored.snapshot_end_version AS snapshot_end_version,
    stored.pending_base_version AS pending_base_version,
    stored.updated_at AS updated_at,
    (
      SELECT pending.partial_end_version_vector
      FROM document_history_updates pending
      WHERE pending.app_kind = stored.app_kind
        AND pending.local_id = stored.local_id
        AND pending.update_id IS NOT NULL
      ORDER BY pending.created_at DESC, pending.rowid DESC
      LIMIT 1
    ) AS latest_pending_end_version,
    document_projection.title AS document_name,
    document_projection.container_id AS document_container_id,
    ${getContainerOrganizationAttributionSql({
      containerAlias: "document_container",
      projectionAlias: "document_projection",
    })} AS document_organization_id,
    CASE
      WHEN metadata_container.server_created_at IS NULL THEN NULL
      ELSE metadata_container.id
    END AS container_remote_id,
    ${getContainerDisplayNameSql("metadata_container")} AS container_name,
    metadata_container.id AS metadata_container_id,
    NULLIF(metadata_container.organization_id, '') AS metadata_organization_id,
    stored.sync_failure_code AS failure_code,
    stored.sync_failure_message AS failure_message,
    stored.sync_failure_attempted_at AS failure_attempted_at
  FROM documents stored
  LEFT JOIN document_projection
    ON stored.app_kind = 'documents'
    AND document_projection.local_id = stored.local_id
  LEFT JOIN containers document_container
    ON document_container.id = document_projection.container_id
  LEFT JOIN containers metadata_container
    ON stored.app_kind = 'container-metadata'
    AND metadata_container.id = stored.local_id
  WHERE stored.snapshot_end_version <> ''
    -- A marker equal to the content frontier covers it, so a settled record
    -- is never a candidate. With the term above this matches
    -- documents_deferred_tail_idx, so the scan reads only unsettled records.
    AND stored.pending_base_version IS NOT stored.snapshot_end_version
    -- Dormant retained metadata (row 4, access_revoked) has no containers
    -- row; keep it out of deferred-tail candidates until re-attach, matching
    -- the pending-write sources guard.
    AND (stored.app_kind <> 'container-metadata'
      OR metadata_container.id IS NOT NULL)
    AND (
      stored.pending_base_version IS NOT NULL
      OR EXISTS (
        SELECT 1
        FROM document_history_updates pending
        WHERE pending.app_kind = stored.app_kind
          AND pending.local_id = stored.local_id
          AND pending.update_id IS NOT NULL
      )
    )
`;

function hasUncoveredTail(input: {
  currentVersion: string;
  latestPendingEndVersion: string | null;
  pendingBaseVersion: string | null;
}): boolean {
  const coverageVersions = [
    input.latestPendingEndVersion,
    input.pendingBaseVersion,
  ].filter((value): value is string => value !== null);
  const validCoverageVersions: string[] = [];
  for (const coverageVersion of coverageVersions) {
    try {
      validCoverageVersions.push(mergeVersionVectors([coverageVersion]));
    } catch {
      // Corrupt coverage must not make the diagnostic claim an uncovered write.
      return false;
    }
  }
  if (validCoverageVersions.length === 0) {
    return false;
  }

  try {
    const mergedCoverage = mergeVersionVectors(validCoverageVersions);
    return !satisfiesVersionVector(mergedCoverage, input.currentVersion);
  } catch {
    // Corrupt coverage must not make the diagnostic claim an uncovered write.
    return false;
  }
}

function getObjectKind(appKind: string): PendingWriteQueueObjectKind {
  if (appKind === "documents") return "document";
  if (appKind === "container-metadata") return "container";
  return "unknown";
}

function mapDeferredTailCandidate(
  row: Record<string, unknown>,
): PendingWriteCandidate | null {
  const appKind = readRowNonEmptyString(row, "app_kind");
  const localId = readRowNonEmptyString(row, "local_id");
  const currentVersion = readRowNonEmptyString(row, "snapshot_end_version");
  if (!appKind || !localId || !currentVersion) {
    return null;
  }
  if (
    !hasUncoveredTail({
      currentVersion,
      latestPendingEndVersion: readRowNonEmptyString(
        row,
        "latest_pending_end_version",
      ),
      pendingBaseVersion: readRowNonEmptyString(row, "pending_base_version"),
    })
  ) {
    return null;
  }

  const objectKind = getObjectKind(appKind);
  const updatedAt = readRowNonEmptyString(row, "updated_at");
  const lastError = readRowNonEmptyString(row, "failure_message");
  const refusalCode = resolvePendingWriteRefusalCode({
    failureCode: readRowNonEmptyString(row, "failure_code"),
    holdKind: null,
    intentSyncStatus: null,
    lastError,
    operationKind: "deferred-update",
  });
  return {
    byteLength: 0,
    containerId:
      objectKind === "container"
        ? readRowNonEmptyString(row, "metadata_container_id")
        : objectKind === "document"
          ? readRowNonEmptyString(row, "document_container_id")
          : null,
    count: 1,
    createdAt: updatedAt,
    inclusion: "always",
    kind: "deferred-update",
    // Carry the scope's recorded sync failure so a covering deferred-update
    // candidate never hides the diagnostic a suppressed failure-only item
    // would have shown.
    lastAttemptedAt: readRowNonEmptyString(row, "failure_attempted_at"),
    lastError,
    localId,
    name:
      objectKind === "container"
        ? readRowNonEmptyString(row, "container_name")
        : objectKind === "document"
          ? readRowNonEmptyString(row, "document_name")
          : null,
    namespace: objectKind === "unknown" ? appKind : null,
    objectKind,
    organizationId:
      objectKind === "container"
        ? readRowNonEmptyString(row, "metadata_organization_id")
        : objectKind === "document"
          ? readRowNonEmptyString(row, "document_organization_id")
          : null,
    refusalCode,
    remoteId:
      objectKind === "container"
        ? readRowNonEmptyString(row, "container_remote_id")
        : readRowNonEmptyString(row, "stored_remote_id"),
    status: refusalCode === "remotely_purged" ? "blocked" : "pending",
    targetContainerId: null,
    updatedAt,
  };
}

export async function listDeferredPendingWriteCandidates(
  execSql: ExecSql,
): Promise<PendingWriteCandidate[]> {
  const rows = await execSql(DEFERRED_TAIL_CANDIDATE_SQL);
  return rows.flatMap((row) => {
    const candidate = mapDeferredTailCandidate(row);
    return candidate ? [candidate] : [];
  });
}

const DEFERRED_TAIL_SCOPE_SQL = `
  SELECT
    stored.snapshot_end_version AS snapshot_end_version,
    stored.pending_base_version AS pending_base_version,
    (
      SELECT pending.partial_end_version_vector
      FROM document_history_updates pending
      WHERE pending.app_kind = stored.app_kind
        AND pending.local_id = stored.local_id
        AND pending.update_id IS NOT NULL
      ORDER BY pending.created_at DESC, pending.rowid DESC
      LIMIT 1
    ) AS latest_pending_end_version
  FROM documents stored
  WHERE stored.app_kind = ? AND stored.local_id = ?
    AND stored.snapshot_end_version <> ''
    -- Dormant retained metadata (row 4, access_revoked) has no containers
    -- row; it is not queued work until re-attach, matching the candidate
    -- scan's guard.
    AND (stored.app_kind <> 'container-metadata'
      OR EXISTS (SELECT 1 FROM containers WHERE containers.id = stored.local_id))
  LIMIT 1
`;

/**
 * Whether this one scope has a deferred write: durable-tail content ahead of
 * its covered frontier, possibly with no queued update rows at all. The same
 * coverage check as the candidate scan, narrowed to a single scope, so
 * "queued work" classifications agree with the item the panel rendered.
 */
export async function hasDeferredTailScopeWork(
  execSql: ExecSql,
  scope: { appKind: string; localId: string },
): Promise<boolean> {
  const rows = await execSql(DEFERRED_TAIL_SCOPE_SQL, [
    scope.appKind,
    scope.localId,
  ]);
  const row = rows[0];
  if (!row) {
    return false;
  }
  const currentVersion = readRowNonEmptyString(row, "snapshot_end_version");
  if (!currentVersion) {
    return false;
  }
  return hasUncoveredTail({
    currentVersion,
    latestPendingEndVersion: readRowNonEmptyString(
      row,
      "latest_pending_end_version",
    ),
    pendingBaseVersion: readRowNonEmptyString(row, "pending_base_version"),
  });
}
