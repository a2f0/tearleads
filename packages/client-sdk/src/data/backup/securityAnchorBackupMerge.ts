import {
  getRustBackupClient,
  unwrapRustInvalidArgument,
} from "../shared/rustClient";
import { uniqueBackupTableByName } from "./backupTableValidation";
import type { BackupIndex, BackupTable } from "./backupTypes";
import {
  ACCESS_MANIFEST_CHECKPOINT_COLUMNS,
  ACCESS_MANIFEST_CHECKPOINT_TABLE_NAME,
  mergeAccessManifestCheckpointBackupTables,
} from "./keyingCheckpointBackupMerge";
import {
  mergeOrganizationFounderBackupTables,
  ORGANIZATION_FOUNDER_COLUMNS,
  ORGANIZATION_FOUNDER_TABLE_NAME,
} from "./organizationFounderBackupMerge";
import {
  mergePrincipalGrantRetirementBackupTables,
  PRINCIPAL_GRANT_RETIREMENT_COLUMNS,
  PRINCIPAL_GRANT_RETIREMENT_TABLE_NAME,
} from "./principalGrantRetirementBackupMerge";
import {
  mergePrincipalPolicyCheckpointBackupTables,
  PRINCIPAL_POLICY_CHECKPOINT_COLUMNS,
  PRINCIPAL_POLICY_CHECKPOINT_TABLE_NAME,
} from "./principalPolicyCheckpointBackupMerge";
import {
  DOCUMENT_PURGE_CHECKPOINT_COLUMNS,
  DOCUMENT_PURGE_CHECKPOINT_TABLE_NAME,
  mergeDocumentPurgeCheckpointBackupTables,
  mergeSecurityIncidentBackupTables,
  SECURITY_INCIDENT_COLUMNS,
  SECURITY_INCIDENT_TABLE_NAME,
} from "./terminalSecurityAnchorBackupMerge";
import {
  mergeTrustedIdentityPinBackupTables,
  TRUSTED_IDENTITY_PIN_COLUMNS,
  TRUSTED_IDENTITY_PIN_TABLE_NAME,
} from "./trustedIdentityPinBackupMerge";

/**
 * Anchor columns each merge requires on both sides. These must stay equal to
 * the SDK's SQLite schema for the table (asserted by the neighbouring test);
 * columns added later on either side pass through per `project_backup_row`.
 */
export const securityAnchorBackupColumns: ReadonlyMap<
  string,
  ReadonlyArray<string>
> = new Map([
  [ORGANIZATION_FOUNDER_TABLE_NAME, ORGANIZATION_FOUNDER_COLUMNS],
  [PRINCIPAL_GRANT_RETIREMENT_TABLE_NAME, PRINCIPAL_GRANT_RETIREMENT_COLUMNS],
  [ACCESS_MANIFEST_CHECKPOINT_TABLE_NAME, ACCESS_MANIFEST_CHECKPOINT_COLUMNS],
  [PRINCIPAL_POLICY_CHECKPOINT_TABLE_NAME, PRINCIPAL_POLICY_CHECKPOINT_COLUMNS],
  [TRUSTED_IDENTITY_PIN_TABLE_NAME, TRUSTED_IDENTITY_PIN_COLUMNS],
  [DOCUMENT_PURGE_CHECKPOINT_TABLE_NAME, DOCUMENT_PURGE_CHECKPOINT_COLUMNS],
  [SECURITY_INCIDENT_TABLE_NAME, SECURITY_INCIDENT_COLUMNS],
]);

export function isSecurityAnchorTableName(name: string): boolean {
  return securityAnchorBackupColumns.has(name.toLowerCase());
}

/**
 * An anchor table keeps the live schema whenever the live table exists, so the
 * live indexes are the ones that fit it. Backed by `tearleads-client`.
 */
export function mergeSecurityAnchorBackupIndexes(input: {
  readonly current: ReadonlyArray<BackupIndex>;
  readonly currentTableNames: ReadonlySet<string>;
  readonly restored: ReadonlyArray<BackupIndex>;
}): BackupIndex[] {
  const response = unwrapRustInvalidArgument(() =>
    getRustBackupClient().mergeSecurityAnchorIndexes({
      current: input.current.map((idx) => ({
        name: idx.name,
        sql: idx.sql,
        tableName: idx.tableName,
      })),
      currentTableNames: [...input.currentTableNames],
      restored: input.restored.map((idx) => ({
        name: idx.name,
        sql: idx.sql,
        tableName: idx.tableName,
      })),
    }),
  );
  return response.indexes.map((idx) => ({
    name: idx.name,
    sql: idx.sql,
    tableName: idx.tableName,
  }));
}

/**
 * Preserve the strongest local trust decision across a full database restore.
 * Missing tables are valid because client security schemas are created lazily.
 */
export async function mergeSecurityAnchorBackupTables(input: {
  readonly current: ReadonlyArray<BackupTable>;
  readonly restored: ReadonlyArray<BackupTable>;
}): Promise<BackupTable[]> {
  const tableInput = (name: string) => ({
    current: uniqueBackupTableByName(input.current, name),
    restored: uniqueBackupTableByName(input.restored, name),
  });
  const mergedAccessCheckpoints = mergeAccessManifestCheckpointBackupTables(
    tableInput(ACCESS_MANIFEST_CHECKPOINT_TABLE_NAME),
  );
  const mergedPrincipalCheckpoints = mergePrincipalPolicyCheckpointBackupTables(
    tableInput(PRINCIPAL_POLICY_CHECKPOINT_TABLE_NAME),
  );
  const mergedIdentityPins = mergeTrustedIdentityPinBackupTables(
    tableInput(TRUSTED_IDENTITY_PIN_TABLE_NAME),
  );
  const mergedFounders = mergeOrganizationFounderBackupTables(
    tableInput(ORGANIZATION_FOUNDER_TABLE_NAME),
  );
  const mergedPurgeCheckpoints = mergeDocumentPurgeCheckpointBackupTables(
    tableInput(DOCUMENT_PURGE_CHECKPOINT_TABLE_NAME),
  );
  const mergedRetirements = mergePrincipalGrantRetirementBackupTables(
    tableInput(PRINCIPAL_GRANT_RETIREMENT_TABLE_NAME),
  );
  const mergedIncidents = await mergeSecurityIncidentBackupTables(
    tableInput(SECURITY_INCIDENT_TABLE_NAME),
  );

  return [
    ...input.restored.filter((table) => !isSecurityAnchorTableName(table.name)),
    ...(mergedAccessCheckpoints ? [mergedAccessCheckpoints] : []),
    ...(mergedPrincipalCheckpoints ? [mergedPrincipalCheckpoints] : []),
    ...(mergedIdentityPins ? [mergedIdentityPins] : []),
    ...(mergedPurgeCheckpoints ? [mergedPurgeCheckpoints] : []),
    ...(mergedRetirements ? [mergedRetirements] : []),
    ...(mergedIncidents ? [mergedIncidents] : []),
    ...(mergedFounders ? [mergedFounders] : []),
  ];
}
