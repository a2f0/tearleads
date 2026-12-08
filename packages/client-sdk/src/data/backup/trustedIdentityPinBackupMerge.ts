import { SecurityAnchorKind } from "@tearleads/core";
import { mergeRustAnchorTable } from "./backupTableValidation";
import type { BackupTable } from "./backupTypes";

export const TRUSTED_IDENTITY_PIN_TABLE_NAME = "trusted_user_identity_pins";

export const TRUSTED_IDENTITY_PIN_COLUMNS: ReadonlyArray<string> = [
  "identity_trust_domain",
  "user_id",
  "format_version",
  "signing_suite",
  "signing_public_key",
  "signing_key_fingerprint",
  "encapsulation_suite",
  "encapsulation_public_key",
  "encapsulation_key_fingerprint",
  "first_seen_at",
  "provenance",
];

/** Merge backup pins without resetting an existing trust decision (`tearleads-client`). */
export function mergeTrustedIdentityPinBackupTables(input: {
  readonly current: BackupTable | null;
  readonly restored: BackupTable | null;
}): BackupTable | null {
  return mergeRustAnchorTable({
    current: input.current,
    kind: SecurityAnchorKind.TRUSTED_USER_IDENTITY_PINS,
    restored: input.restored,
  });
}
