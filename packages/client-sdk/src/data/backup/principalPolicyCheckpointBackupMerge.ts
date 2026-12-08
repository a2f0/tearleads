import { SecurityAnchorKind } from "@tearleads/core";
import { mergeRustAnchorTable } from "./backupTableValidation";
import type { BackupTable } from "./backupTypes";

export const PRINCIPAL_POLICY_CHECKPOINT_TABLE_NAME =
  "principal_policy_checkpoints";

export const PRINCIPAL_POLICY_CHECKPOINT_COLUMNS: ReadonlyArray<string> = [
  "principal_type",
  "principal_id",
  "organization_id",
  "version",
  "state_hash",
  "updated_at",
];

/** Ownership and the anti-rollback pin survive a restore together (`tearleads-client`). */
export function mergePrincipalPolicyCheckpointBackupTables(input: {
  readonly current: BackupTable | null;
  readonly restored: BackupTable | null;
}): BackupTable | null {
  return mergeRustAnchorTable({
    current: input.current,
    kind: SecurityAnchorKind.PRINCIPAL_POLICY_CHECKPOINTS,
    restored: input.restored,
  });
}
