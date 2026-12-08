import { SecurityAnchorKind } from "@tearleads/core";
import { KeyingVerificationError } from "@tearleads/crypto";
import type { SecurityIncidentContext } from "../shared/securityIncidents";
import { mergeRustAnchorTable } from "./backupTableValidation";
import type { BackupSqlRow, BackupTable } from "./backupTypes";
import { incidentIdentityColumns } from "./securityIncidentBackupValidation";

export const DOCUMENT_PURGE_CHECKPOINT_TABLE_NAME =
  "document_purge_checkpoints";
export const SECURITY_INCIDENT_TABLE_NAME = "security_incidents";
export const DOCUMENT_PURGE_CHECKPOINT_COLUMNS: ReadonlyArray<string> = [
  "document_id",
  "organization_id",
  "document_manifest_hash",
  "purge_event_hash",
  "updated_at",
];
export const SECURITY_INCIDENT_COLUMNS: ReadonlyArray<string> = [
  "id",
  ...incidentIdentityColumns,
  "detected_at",
  "last_detected_at",
  "occurrence_count",
];

const PURGE_CONFLICT_LABEL = "Document purge checkpoint";

function requireConflictString(row: BackupSqlRow, column: string): string {
  const value = row[column];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(
      `${PURGE_CONFLICT_LABEL} backup has an invalid ${column} value`,
    );
  }
  return value;
}

function requireConflictHash(row: BackupSqlRow, column: string): string {
  const value = requireConflictString(row, column);
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(
      `${PURGE_CONFLICT_LABEL} backup has an invalid ${column} value`,
    );
  }
  return value;
}

/**
 * Raised when a restored backup's `document_purge_checkpoints` row disagrees
 * with the locally verified purge checkpoint.
 */
export class DocumentPurgeCheckpointConflictError extends KeyingVerificationError {
  readonly documentId: string;
  readonly incident: SecurityIncidentContext;

  constructor(current: BackupSqlRow, restored: BackupSqlRow) {
    super(
      "object_mismatch",
      "Backup disagrees with the local document purge checkpoint",
    );
    this.name = "DocumentPurgeCheckpointConflictError";
    this.documentId = requireConflictString(current, "document_id");
    this.incident = {
      evidenceHashes: {
        current_document_manifest_hash: requireConflictHash(
          current,
          "document_manifest_hash",
        ),
        current_purge_event_hash: requireConflictHash(
          current,
          "purge_event_hash",
        ),
        restored_document_manifest_hash: requireConflictHash(
          restored,
          "document_manifest_hash",
        ),
        restored_purge_event_hash: requireConflictHash(
          restored,
          "purge_event_hash",
        ),
      },
      objectId: this.documentId,
      objectKind: "document",
      operation: "backup.restore",
      organizationId: requireConflictString(current, "organization_id"),
    };
  }
}

type Tables = {
  readonly current: BackupTable | null;
  readonly restored: BackupTable | null;
};

/** Monotonic `document_purge_checkpoints` merge backed by `tearleads-client`. */
export function mergeDocumentPurgeCheckpointBackupTables(
  input: Tables,
): BackupTable | null {
  return mergeRustAnchorTable({
    current: input.current,
    kind: SecurityAnchorKind.DOCUMENT_PURGE_CHECKPOINTS,
    onPurgeConflict: (conflict) => {
      throw new DocumentPurgeCheckpointConflictError(
        {
          document_id: conflict.documentId,
          document_manifest_hash: conflict.currentDocumentManifestHash,
          organization_id: conflict.organizationId,
          purge_event_hash: conflict.currentPurgeEventHash,
        },
        {
          document_id: conflict.documentId,
          document_manifest_hash: conflict.restoredDocumentManifestHash,
          organization_id: conflict.organizationId,
          purge_event_hash: conflict.restoredPurgeEventHash,
        },
      );
    },
    restored: input.restored,
  });
}

/** Monotonic `security_incidents` merge, verification, and retention (`tearleads-client`). */
export async function mergeSecurityIncidentBackupTables(
  input: Tables,
): Promise<BackupTable | null> {
  return mergeRustAnchorTable({
    current: input.current,
    kind: SecurityAnchorKind.SECURITY_INCIDENTS,
    nowMs: Date.now(),
    restored: input.restored,
  });
}
