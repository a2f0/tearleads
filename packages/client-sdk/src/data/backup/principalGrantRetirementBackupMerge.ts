import { SecurityAnchorKind } from "@tearleads/core";
import { mergeRustAnchorTable } from "./backupTableValidation";
import type { BackupTable } from "./backupTypes";

export const PRINCIPAL_GRANT_RETIREMENT_TABLE_NAME =
  "principal_grant_retirements";
export const PRINCIPAL_GRANT_RETIREMENT_COLUMNS: readonly string[] = [
  "organization_id",
  "container_id",
  "principal_id",
  "policy_state_hash",
];

/** A restore cannot undo an acknowledged expectation that a grant is retired (`tearleads-client`). */
export function mergePrincipalGrantRetirementBackupTables(input: {
  current: BackupTable | null;
  restored: BackupTable | null;
}): BackupTable | null {
  return mergeRustAnchorTable({
    current: input.current,
    kind: SecurityAnchorKind.PRINCIPAL_GRANT_RETIREMENTS,
    restored: input.restored,
  });
}
