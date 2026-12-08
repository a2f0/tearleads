import { SecurityAnchorKind } from "@tearleads/core";
import { mergeRustAnchorTable } from "./backupTableValidation";
import type { BackupTable } from "./backupTypes";

export const ACCESS_MANIFEST_CHECKPOINT_TABLE_NAME =
  "access_manifest_checkpoints";

export const ACCESS_MANIFEST_CHECKPOINT_COLUMNS: ReadonlyArray<string> = [
  "object_kind",
  "organization_id",
  "object_id",
  "epoch",
  "manifest_hash",
  "updated_at",
];

/** Monotonic `access_manifest_checkpoints` merge backed by `tearleads-client`. */
export function mergeAccessManifestCheckpointBackupTables(input: {
  readonly current: BackupTable | null;
  readonly restored: BackupTable | null;
}): BackupTable | null {
  return mergeRustAnchorTable({
    current: input.current,
    kind: SecurityAnchorKind.ACCESS_MANIFEST_CHECKPOINTS,
    restored: input.restored,
  });
}
