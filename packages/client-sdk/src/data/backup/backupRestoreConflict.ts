import { KeyingVerificationError } from "@tearleads/crypto";
import type {
  SecurityIncidentContext,
  SecurityIncidentRecordingStatus,
} from "../shared/securityIncidents";
import type { BackupSqlRow } from "./backupTypes";

export type { SecurityIncidentRecordingStatus };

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

export interface PurgeCheckpointConflict {
  readonly conflict: DocumentPurgeCheckpointConflictError;
  readonly rollbackFailures: ReadonlyArray<unknown>;
}

export class BackupRestoreConflictError extends Error {
  readonly conflict: DocumentPurgeCheckpointConflictError;
  readonly ledgerFailures: ReadonlyArray<unknown>;
  readonly recording: SecurityIncidentRecordingStatus;
  readonly rollbackFailures: ReadonlyArray<unknown>;

  constructor(
    input: PurgeCheckpointConflict & {
      readonly cause: unknown;
      readonly ledgerFailures: ReadonlyArray<unknown>;
      readonly recording: SecurityIncidentRecordingStatus;
    },
  ) {
    super(input.conflict.message, { cause: input.cause });
    this.name = "BackupRestoreConflictError";
    this.conflict = input.conflict;
    this.ledgerFailures = input.ledgerFailures;
    this.recording = input.recording;
    this.rollbackFailures = input.rollbackFailures;
  }
}
