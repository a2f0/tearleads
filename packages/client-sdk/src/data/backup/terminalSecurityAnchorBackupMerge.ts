import {
  type DocumentPurgeConflictInfo,
  SecurityAnchorKind,
} from "@tearleads/core";
import { KeyingVerificationError } from "@tearleads/crypto";
import type { SecurityIncidentContext } from "../shared/securityIncidents";
import { mergeRustAnchorTable } from "./backupTableValidation";
import type { BackupTable } from "./backupTypes";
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

/**
 * Raised when a restored backup's `document_purge_checkpoints` row disagrees
 * with the locally verified purge checkpoint.
 */
export class DocumentPurgeCheckpointConflictError extends KeyingVerificationError {
  readonly documentId: string;
  readonly incident: SecurityIncidentContext;

  constructor(conflict: DocumentPurgeConflictInfo) {
    super(
      "object_mismatch",
      "Backup disagrees with the local document purge checkpoint",
    );
    this.name = "DocumentPurgeCheckpointConflictError";
    this.documentId = conflict.documentId;
    this.incident = {
      evidenceHashes: {
        current_document_manifest_hash: conflict.currentDocumentManifestHash,
        current_purge_event_hash: conflict.currentPurgeEventHash,
        restored_document_manifest_hash: conflict.restoredDocumentManifestHash,
        restored_purge_event_hash: conflict.restoredPurgeEventHash,
      },
      objectId: conflict.documentId,
      objectKind: "document",
      operation: "backup.restore",
      organizationId: conflict.organizationId,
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
      throw new DocumentPurgeCheckpointConflictError(conflict);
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
