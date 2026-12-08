import {
  type BackupSqlRowMessage,
  type BackupTableMessage,
  type DocumentPurgeConflictInfo,
  type SecurityAnchorKind,
  TearleadsCoreError,
} from "@tearleads/core";
import { getRustBackupClient } from "../shared/rustClient";
import type { BackupSqlRow, BackupSqlValue, BackupTable } from "./backupTypes";

const INVALID_ARG_PREFIX = "invalid argument: ";

export function runRustBackup<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (
      error instanceof TearleadsCoreError &&
      error.message.startsWith(INVALID_ARG_PREFIX)
    ) {
      throw new Error(error.message.slice(INVALID_ARG_PREFIX.length), {
        cause: error,
      });
    }
    throw error;
  }
}

type ProtoSqlValueInit =
  | { kind: { case: "isNull"; value: true } }
  | { kind: { case: "stringValue"; value: string } }
  | { kind: { case: "numberValue"; value: number } };

function encodeSqlValue(value: BackupSqlValue): ProtoSqlValueInit {
  if (typeof value === "string") {
    return { kind: { case: "stringValue", value } };
  }
  if (typeof value === "number") {
    return { kind: { case: "numberValue", value } };
  }
  return { kind: { case: "isNull", value: true } };
}

export function encodeBackupRowProto(row: BackupSqlRow): {
  fields: Array<{
    column: string;
    value: ProtoSqlValueInit;
  }>;
} {
  return {
    fields: Object.entries(row).map(([column, value]) => ({
      column,
      value: encodeSqlValue(value ?? null),
    })),
  };
}

function decodeBackupRowProto(row: BackupSqlRowMessage): BackupSqlRow {
  const entries: Array<[string, BackupSqlValue]> = [];
  for (const field of row.fields) {
    const kind = field.value?.kind;
    let decoded: BackupSqlValue = null;
    if (kind?.case === "stringValue") {
      decoded = kind.value;
    } else if (kind?.case === "numberValue") {
      decoded = kind.value;
    }
    entries.push([field.column, decoded]);
  }
  return Object.fromEntries(entries);
}

function encodeBackupTableProto(table: BackupTable) {
  return {
    columns: [...table.columns],
    name: table.name,
    rows: table.rows.map(encodeBackupRowProto),
    sql: table.sql,
  };
}

function decodeBackupTableProto(table: BackupTableMessage): BackupTable {
  return {
    columns: [...table.columns],
    name: table.name,
    rows: table.rows.map(decodeBackupRowProto),
    sql: table.sql,
  };
}

export function mergeRustAnchorTable(input: {
  readonly current: BackupTable | null;
  readonly kind: SecurityAnchorKind;
  readonly nowMs?: number | undefined;
  readonly onPurgeConflict?: (conflict: DocumentPurgeConflictInfo) => never;
  readonly restored: BackupTable | null;
}): BackupTable | null {
  const response = runRustBackup(() =>
    getRustBackupClient().mergeSecurityAnchorTable({
      ...(input.current
        ? { current: encodeBackupTableProto(input.current) }
        : {}),
      hasCurrent: input.current !== null,
      hasRestored: input.restored !== null,
      kind: input.kind,
      nowMs: input.nowMs ?? 0,
      ...(input.restored
        ? { restored: encodeBackupTableProto(input.restored) }
        : {}),
    }),
  );
  if (response.hasPurgeConflict && response.purgeConflict) {
    if (input.onPurgeConflict) {
      input.onPurgeConflict(response.purgeConflict);
    }
    throw new Error(
      "Backup disagrees with the local document purge checkpoint",
    );
  }
  if (!response.hasTable || !response.table) {
    return null;
  }
  return decodeBackupTableProto(response.table);
}

export function uniqueBackupTableByName(
  tables: ReadonlyArray<BackupTable>,
  tableName: string,
): BackupTable | null {
  const expectedName = tableName.toLowerCase();
  const matches = tables.filter(
    (table) => table.name.toLowerCase() === expectedName,
  );
  if (matches.length > 1) {
    throw new Error(`Backup contains duplicate ${tableName} tables`);
  }
  return matches[0] ?? null;
}
