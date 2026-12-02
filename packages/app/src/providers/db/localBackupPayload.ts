export const BACKUP_PAYLOAD_FORMAT = "tearleads.local-backup.payload";
/**
 * Current local schema. v18 retires pre-reset v17 backups that could lack
 * `contact_projection.birthday` or contain the Epoch-4-retired projection
 * tables (`birth_certificate_projection`, `credit_card_projection`,
 * `driver_license_projection`, `passport_projection`).
 * v17 requires identity-bundle commitments in every
 * persisted principal projection; obsolete caches and authored work require
 * an explicit reset, never an identity-pin/checkpoint migration.
 * v16 adds durable ordinary creation intents
 * (`organization_provisioning_attempts.creation_intent`); older backups may
 * contain the obsolete table without that required column. v14 added identity pin provenance
 * (`trusted_user_identity_pins.provenance`), which older backups cannot
 * supply without guessing how each pin was trusted; v13 folded one-row-per-key side tables and the
 * structural intent tables into their host rows and `local_intents`; v12
 * folded container sync lane checks into the watermark rows
 * (`container_sync_watermarks.checked_at`); v11 folded the
 * outbound write queue into the history update log
 * (`document_history_updates.update_id`), so an older backup's queued updates
 * would restore into a table the runtime no longer reads; v10 added the
 * verified manifest bundle cache; v9 changed the organization read-model table
 * shapes.
 */
export const BACKUP_FORMAT_VERSION = 18;

export type BackupSqlValue = string | number | null;
export type BackupSqlRow = Record<string, BackupSqlValue>;

export interface BackupSummary {
  readonly blobBytes: number;
  readonly blobCount: number;
  readonly missingBlobCount: number;
  readonly rowCount: number;
  readonly tableCount: number;
}

export interface BackupTable {
  readonly columns: ReadonlyArray<string>;
  readonly name: string;
  readonly rows: ReadonlyArray<BackupSqlRow>;
  readonly sql: string;
}

export interface BackupIndex {
  readonly name: string;
  readonly sql: string;
  readonly tableName: string;
}

export interface BackupBlob {
  readonly byteLength: number;
  readonly bytesBase64: string;
  readonly storageKey: string;
}

export interface BackupPayload {
  readonly blobs: ReadonlyArray<BackupBlob>;
  readonly createdAt: string;
  readonly database: {
    readonly indexes: ReadonlyArray<BackupIndex>;
    readonly tables: ReadonlyArray<BackupTable>;
  };
  readonly format: typeof BACKUP_PAYLOAD_FORMAT;
  readonly missingBlobStorageKeys: ReadonlyArray<string>;
  readonly source: {
    readonly databaseId: string | null;
    readonly signingFingerprint: string | null;
    readonly userAgent: string | null;
  };
  readonly summary: BackupSummary;
  readonly version: typeof BACKUP_FORMAT_VERSION;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readRecord(
  value: unknown,
  label: string,
): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object.`);
  }

  return value;
}

export function readProperty(
  record: Record<string, unknown>,
  key: string,
): unknown {
  return record[key];
}

function readArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error(`${label} must be an array.`);
  }

  return value;
}

export function readString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string.`);
  }

  return value;
}

function readNullableString(value: unknown, label: string): string | null {
  if (value === null) {
    return null;
  }

  return readString(value, label);
}

export function readNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${label} must be a finite number.`);
  }

  return value;
}

function readBackupSqlValue(value: unknown, label: string): BackupSqlValue {
  if (value === null || typeof value === "string") {
    return value;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }

  throw new Error(`${label} must be a string, number, or null.`);
}

function readStringArray(value: unknown, label: string): string[] {
  return readArray(value, label).map((item, index) =>
    readString(item, `${label}[${index}]`),
  );
}

export function parseJson(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch (error) {
    throw new Error("Backup file must be valid JSON.", { cause: error });
  }
}

function validateBackupTable(value: unknown, index: number): BackupTable {
  const table = readRecord(value, `Backup table ${index + 1}`);
  const columns = readStringArray(
    readProperty(table, "columns"),
    `Backup table ${index + 1} columns`,
  );
  const rows = readArray(
    readProperty(table, "rows"),
    `Backup table ${index + 1} rows`,
  ).map((rowValue, rowIndex) => {
    const row = readRecord(
      rowValue,
      `Backup table ${index + 1} row ${rowIndex + 1}`,
    );

    return Object.fromEntries(
      columns.map((column) => [
        column,
        readBackupSqlValue(
          row[column],
          `Backup table ${index + 1} row ${rowIndex + 1} column ${column}`,
        ),
      ]),
    );
  });

  return {
    columns,
    name: readString(
      readProperty(table, "name"),
      `Backup table ${index + 1} name`,
    ),
    rows,
    sql: readString(
      readProperty(table, "sql"),
      `Backup table ${index + 1} SQL`,
    ),
  };
}

function validateBackupIndex(value: unknown, index: number): BackupIndex {
  const backupIndex = readRecord(value, `Backup index ${index + 1}`);

  return {
    name: readString(
      readProperty(backupIndex, "name"),
      `Backup index ${index + 1} name`,
    ),
    sql: readString(
      readProperty(backupIndex, "sql"),
      `Backup index ${index + 1} SQL`,
    ),
    tableName: readString(
      readProperty(backupIndex, "tableName"),
      `Backup index ${index + 1} table name`,
    ),
  };
}

function validateBackupBlob(value: unknown, index: number): BackupBlob {
  const blob = readRecord(value, `Backup blob ${index + 1}`);

  return {
    byteLength: readNumber(
      readProperty(blob, "byteLength"),
      `Backup blob ${index + 1} size`,
    ),
    bytesBase64: readString(
      readProperty(blob, "bytesBase64"),
      `Backup blob ${index + 1} bytes`,
    ),
    storageKey: readString(
      readProperty(blob, "storageKey"),
      `Backup blob ${index + 1} storage key`,
    ),
  };
}

export function assertCurrentBackupPayload(value: unknown): void {
  const payload = readRecord(value, "Backup payload");
  if (readProperty(payload, "format") !== BACKUP_PAYLOAD_FORMAT) {
    throw new Error("Backup payload format is not supported.");
  }
  if (readProperty(payload, "version") !== BACKUP_FORMAT_VERSION) {
    throw new Error("Backup payload version is not supported.");
  }
}

export function validateBackupPayload(value: unknown): BackupPayload {
  assertCurrentBackupPayload(value);
  const payload = readRecord(value, "Backup payload");
  const database = readRecord(
    readProperty(payload, "database"),
    "Backup database",
  );
  const source = readRecord(readProperty(payload, "source"), "Backup source");
  const summary = readRecord(
    readProperty(payload, "summary"),
    "Backup summary",
  );

  return {
    blobs: readArray(readProperty(payload, "blobs"), "Backup blobs").map(
      validateBackupBlob,
    ),
    createdAt: readString(
      readProperty(payload, "createdAt"),
      "Backup creation date",
    ),
    database: {
      indexes: readArray(
        readProperty(database, "indexes"),
        "Backup database indexes",
      ).map(validateBackupIndex),
      tables: readArray(
        readProperty(database, "tables"),
        "Backup database tables",
      ).map(validateBackupTable),
    },
    format: BACKUP_PAYLOAD_FORMAT,
    missingBlobStorageKeys: readStringArray(
      readProperty(payload, "missingBlobStorageKeys"),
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
    summary: {
      blobBytes: readNumber(
        readProperty(summary, "blobBytes"),
        "Backup blob bytes",
      ),
      blobCount: readNumber(
        readProperty(summary, "blobCount"),
        "Backup blob count",
      ),
      missingBlobCount: readNumber(
        readProperty(summary, "missingBlobCount"),
        "Backup missing blob count",
      ),
      rowCount: readNumber(
        readProperty(summary, "rowCount"),
        "Backup row count",
      ),
      tableCount: readNumber(
        readProperty(summary, "tableCount"),
        "Backup table count",
      ),
    },
    version: BACKUP_FORMAT_VERSION,
  };
}
