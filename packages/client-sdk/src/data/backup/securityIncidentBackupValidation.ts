import {
  getRustBackupClient,
  unwrapRustInvalidArgument,
} from "../shared/rustClient";
import { encodeBackupRowProto } from "./backupTableValidation";
import type { BackupSqlRow } from "./backupTypes";

export const incidentIdentityColumns = [
  "trust_domain",
  "code",
  "operation",
  "object_kind",
  "object_id",
  "organization_id",
  "evidence_hashes",
];

/** Validates canonical `evidence_hashes` and `incident_v1_<sha256>` binding (`tearleads-client`). */
export async function validateSecurityIncidentBackupIdentity(
  row: BackupSqlRow,
): Promise<void> {
  unwrapRustInvalidArgument(() =>
    getRustBackupClient().validateSecurityIncidentIdentity({
      row: encodeBackupRowProto(row),
    }),
  );
}
