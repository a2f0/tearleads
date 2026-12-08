import { SecurityAnchorKind } from "@tearleads/core";
import { mergeRustAnchorTable } from "./backupTableValidation";
import type { BackupTable } from "./backupTypes";

export const ORGANIZATION_FOUNDER_TABLE_NAME = "organization_founders";
export const ORGANIZATION_FOUNDER_COLUMNS = [
  "organization_id",
  "user_id",
  "signing_key_fingerprint",
  "genesis_state_hash",
] as const;

/** Restore may add a founder binding, never erase or replace an observed one (`tearleads-client`). */
export function mergeOrganizationFounderBackupTables(input: {
  readonly current: BackupTable | null;
  readonly restored: BackupTable | null;
}): BackupTable | null {
  return mergeRustAnchorTable({
    current: input.current,
    kind: SecurityAnchorKind.ORGANIZATION_FOUNDERS,
    restored: input.restored,
  });
}
