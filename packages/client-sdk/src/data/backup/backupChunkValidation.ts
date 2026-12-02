import {
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_FORMAT,
} from "./backupConstants";
import {
  readArray,
  readBackupSqlValue,
  readNonNegativeSafeInteger,
  readNullableString,
  readProperty,
  readRecord,
  readString,
  readStringArray,
} from "./backupReaders";
import type {
  BackupBlobPartHeader,
  BackupEndSummary,
  BackupIndex,
  BackupManifest,
  BackupSchemaChunk,
  BackupSqlRow,
  BackupSummary,
  BackupTableRowsChunk,
  BackupTableSchema,
} from "./backupTypes";

function validateBackupSummary(value: unknown, label: string): BackupSummary {
  const summary = readRecord(value, label);
  return {
    blobBytes: readNonNegativeSafeInteger(
      readProperty(summary, "blobBytes"),
      `${label} blobBytes`,
    ),
    blobCount: readNonNegativeSafeInteger(
      readProperty(summary, "blobCount"),
      `${label} blobCount`,
    ),
    missingBlobCount: readNonNegativeSafeInteger(
      readProperty(summary, "missingBlobCount"),
      `${label} missingBlobCount`,
    ),
    rowCount: readNonNegativeSafeInteger(
      readProperty(summary, "rowCount"),
      `${label} rowCount`,
    ),
    tableCount: readNonNegativeSafeInteger(
      readProperty(summary, "tableCount"),
      `${label} tableCount`,
    ),
  };
}

export function validateBackupManifest(value: unknown): BackupManifest {
  const manifest = readRecord(value, "Backup manifest");
  if (readProperty(manifest, "format") !== BACKUP_MANIFEST_FORMAT) {
    throw new Error("Backup manifest format is not supported.");
  }
  if (readProperty(manifest, "version") !== BACKUP_FORMAT_VERSION) {
    throw new Error("Backup manifest version is not supported.");
  }
  const source = readRecord(readProperty(manifest, "source"), "Backup source");

  return {
    createdAt: readString(
      readProperty(manifest, "createdAt"),
      "Backup creation date",
    ),
    format: BACKUP_MANIFEST_FORMAT,
    missingBlobStorageKeys: readStringArray(
      readProperty(manifest, "missingBlobStorageKeys"),
      "Backup missing blob keys",
    ),
    source: {
      databaseId: readNullableString(
        readProperty(source, "databaseId"),
        "Backup database ID",
      ),
      signingFingerprint: readNullableString(
        readProperty(source, "signingFingerprint"),
        "Backup signing fingerprint",
      ),
      userAgent: readNullableString(
        readProperty(source, "userAgent"),
        "Backup user agent",
      ),
    },
    summary: validateBackupSummary(
      readProperty(manifest, "summary"),
      "Backup summary",
    ),
    version: BACKUP_FORMAT_VERSION,
  };
}

function validateBackupTableSchema(
  value: unknown,
  index: number,
): BackupTableSchema {
  const table = readRecord(value, `Backup table ${index + 1}`);
  return {
    columns: readStringArray(
      readProperty(table, "columns"),
      `Backup table ${index + 1} columns`,
    ),
    name: readString(
      readProperty(table, "name"),
      `Backup table ${index + 1} name`,
    ),
    sql: readString(
      readProperty(table, "sql"),
      `Backup table ${index + 1} SQL`,
    ),
  };
}

function validateBackupIndex(value: unknown, index: number): BackupIndex {
  const entry = readRecord(value, `Backup index ${index + 1}`);
  return {
    name: readString(
      readProperty(entry, "name"),
      `Backup index ${index + 1} name`,
    ),
    sql: readString(
      readProperty(entry, "sql"),
      `Backup index ${index + 1} SQL`,
    ),
    tableName: readString(
      readProperty(entry, "tableName"),
      `Backup index ${index + 1} table name`,
    ),
  };
}

export function validateBackupSchemaChunk(value: unknown): BackupSchemaChunk {
  const chunk = readRecord(value, "Backup schema chunk");
  return {
    indexes: readArray(readProperty(chunk, "indexes"), "Backup indexes").map(
      validateBackupIndex,
    ),
    tables: readArray(readProperty(chunk, "tables"), "Backup tables").map(
      validateBackupTableSchema,
    ),
  };
}

export function validateBackupTableRowsChunk(
  value: unknown,
  columnsByTable: ReadonlyMap<string, ReadonlyArray<string>>,
): BackupTableRowsChunk {
  const chunk = readRecord(value, "Backup table rows chunk");
  const tableName = readString(
    readProperty(chunk, "tableName"),
    "Backup table rows tableName",
  );
  const columns = columnsByTable.get(tableName);
  if (!columns) {
    throw new Error(
      `Backup rows chunk references unknown table "${tableName}".`,
    );
  }
  const rawRows = readArray(
    readProperty(chunk, "rows"),
    `Backup table "${tableName}" rows`,
  );
  const rows: BackupSqlRow[] = rawRows.map((rowValue, rowIndex) => {
    const row = readRecord(
      rowValue,
      `Backup table "${tableName}" row ${rowIndex + 1}`,
    );
    return Object.fromEntries(
      columns.map((column) => [
        column,
        readBackupSqlValue(
          row[column],
          `Backup table "${tableName}" row ${rowIndex + 1} column ${column}`,
        ),
      ]),
    );
  });
  return { rows, tableName };
}

export function validateBackupBlobPartHeader(
  value: unknown,
  actualDataByteLength: number,
): BackupBlobPartHeader {
  const header = readRecord(value, "Backup blob part header");
  const storageKey = readString(
    readProperty(header, "storageKey"),
    "Backup blob storage key",
  );
  if (storageKey.length === 0) {
    throw new Error("Backup blob storage key must be non-empty.");
  }
  const byteLength = readNonNegativeSafeInteger(
    readProperty(header, "byteLength"),
    "Backup blob byte length",
  );
  const partByteLength = readNonNegativeSafeInteger(
    readProperty(header, "partByteLength"),
    "Backup blob part byte length",
  );
  const partIndex = readNonNegativeSafeInteger(
    readProperty(header, "partIndex"),
    "Backup blob part index",
  );
  const totalParts = readNonNegativeSafeInteger(
    readProperty(header, "totalParts"),
    "Backup blob total parts",
  );
  if (totalParts < 1 || partIndex >= totalParts) {
    throw new Error("Backup blob part index is out of range.");
  }
  if (partByteLength !== actualDataByteLength) {
    throw new Error("Backup blob part byte length does not match payload.");
  }
  return { byteLength, partByteLength, partIndex, storageKey, totalParts };
}

export function validateBackupEndSummary(value: unknown): BackupEndSummary {
  const end = readRecord(value, "Backup end chunk");
  const summary = validateBackupSummary(end, "Backup end chunk");
  const chunkCount = readNonNegativeSafeInteger(
    readProperty(end, "chunkCount"),
    "Backup end chunkCount",
  );
  return { ...summary, chunkCount };
}
