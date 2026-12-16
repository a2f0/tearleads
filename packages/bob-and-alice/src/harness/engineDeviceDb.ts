import type { Database } from "bun:sqlite";
import type {
  SecurityIncident,
  SecurityIncidentObjectKind,
  Tearleads,
} from "@tearleads/client-sdk";
import { resolveCanonicalApiOrigin } from "@tearleads/client-sdk/engine-workflows";
import type { EngineWasmSqliteDatabase } from "@tearleads/core/engine-wasm";
import {
  deriveUserEncryptionKeyPair,
  type KeyingVerificationCode,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { LoggedError } from "./engineDeviceTypes";

type SqliteBinding = string | number | bigint | Uint8Array | null;

export type BunExecSql = (
  sql: string,
  bind?: ReadonlyArray<unknown>,
  options?: { readonly rowMode?: "array" | "object" },
) => Promise<Record<string, unknown>[]>;

export interface EnrolledDeviceCrypto {
  readonly artifactSigner: ReturnType<
    Tearleads["runtime"]["input"]
  >["crypto"]["artifactSigner"];
  readonly userEncryptionSecretKeys: Uint8Array[];
}

const KNOWN_VERIFICATION_CODES = new Set<
  KeyingVerificationCode | "unrecognized_verification_code"
>([
  "duplicate_entry",
  "equivocation",
  "hash_mismatch",
  "invalid_domain",
  "invalid_shape",
  "key_epoch_reuse",
  "missing_dependency",
  "object_mismatch",
  "rollback",
  "signature_mismatch",
  "signer_mismatch",
  "stale_predecessor",
  "unauthorized",
  "unrecognized_verification_code",
]);

function toVerificationCode(
  code: string,
): KeyingVerificationCode | "unrecognized_verification_code" {
  for (const candidate of KNOWN_VERIFICATION_CODES) {
    if (candidate === code) return candidate;
  }
  return "unrecognized_verification_code";
}

function toObjectKind(value: string): SecurityIncidentObjectKind {
  if (
    value === "blob" ||
    value === "container" ||
    value === "document" ||
    value === "principal" ||
    value === "user"
  ) {
    return value;
  }
  return "unknown";
}

function toSqliteBindings(
  bind?: ReadonlyArray<unknown>,
): ReadonlyArray<SqliteBinding> {
  if (!bind) return [];
  return bind.map((value) => {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "bigint" ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    if (typeof value === "boolean") {
      return value ? 1 : 0;
    }
    return value === undefined ? null : String(value);
  });
}

export function createBunSqliteAdapter(db: Database): EngineWasmSqliteDatabase {
  const counts = { last: 0, total: 0 };
  return {
    changes: (total) => (total ? counts.total : counts.last),
    exec(sql, options) {
      const statement = db.query(sql);
      const bindings = toSqliteBindings(options?.bind);
      if (statement.columnNames.length === 0) {
        counts.last = Number(statement.run(...bindings).changes);
        counts.total += counts.last;
        return;
      }
      counts.last = 0;
      options?.columnNames?.push(...statement.columnNames);
      const outputRows = options?.resultRows;
      if (!outputRows) return;
      for (const tuple of statement.values(...bindings)) {
        if (Array.isArray(tuple)) {
          outputRows.push(tuple);
        }
      }
    },
  };
}

export function createBunExecSql(db: Database): BunExecSql {
  return async (sql, bind) => {
    const statement = db.query(sql);
    const bindings = toSqliteBindings(bind);
    if (statement.columnNames.length === 0) {
      statement.run(...bindings);
      return [];
    }
    const rows: Record<string, unknown>[] = [];
    for (const raw of statement.all(...bindings)) {
      if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
        const record: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(raw)) {
          record[key] = value;
        }
        rows.push(record);
      }
    }
    return rows;
  };
}

function decodeEnrolledKeyEpochSecrets(rawSecrets: unknown): Uint8Array[] {
  if (typeof rawSecrets !== "string") return [];
  try {
    const parsed: unknown = JSON.parse(rawSecrets);
    if (!Array.isArray(parsed)) return [];
    const out: Uint8Array[] = [];
    for (let index = parsed.length - 1; index >= 0; index -= 1) {
      const item = parsed[index];
      if (typeof item === "string" && item.length > 0) {
        out.push(deriveUserEncryptionKeyPair(base64ToBytes(item)).secretKey);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function decodeEnrolledArtifactSigner(
  row: object,
): EnrolledDeviceCrypto["artifactSigner"] {
  const deviceId = Reflect.get(row, "device_id");
  const signingPublicKey = Reflect.get(row, "signing_public_key");
  const signingPrivateKey = Reflect.get(row, "signing_private_key");
  const chainStateHash = Reflect.get(row, "chain_state_hash");
  if (
    typeof deviceId !== "string" ||
    deviceId.length === 0 ||
    typeof signingPublicKey !== "string" ||
    signingPublicKey.length === 0 ||
    typeof signingPrivateKey !== "string" ||
    signingPrivateKey.length === 0 ||
    typeof chainStateHash !== "string" ||
    chainStateHash.length === 0
  ) {
    return null;
  }
  const publicKey = base64ToBytes(signingPublicKey);
  const privateKey = base64ToBytes(signingPrivateKey);
  const fingerprint = new Bun.CryptoHasher("sha256")
    .update(publicKey)
    .digest("hex");
  return {
    deviceName: `device:${deviceId}:${chainStateHash}`,
    fingerprint,
    privateKey,
    publicKey,
  };
}

export function readEnrolledDeviceCryptoFromDb(
  db: Database,
  userId: string | null,
  origin: string,
): EnrolledDeviceCrypto {
  const empty: EnrolledDeviceCrypto = {
    artifactSigner: null,
    userEncryptionSecretKeys: [],
  };
  if (!userId) return empty;
  const trustDomain = resolveCanonicalApiOrigin(origin) ?? origin;
  let row: unknown;
  try {
    row = db
      .query(
        'SELECT "status", "device_id", "signing_public_key", "signing_private_key", "key_epoch_secrets", "chain_state_hash" FROM "user_device_enrollments" WHERE "identity_trust_domain" = ? AND "user_id" = ?',
      )
      .get(trustDomain, userId);
  } catch {
    return empty;
  }
  if (typeof row !== "object" || row === null) return empty;
  if (Reflect.get(row, "status") !== "enrolled") return empty;
  return {
    artifactSigner: decodeEnrolledArtifactSigner(row),
    userEncryptionSecretKeys: decodeEnrolledKeyEpochSecrets(
      Reflect.get(row, "key_epoch_secrets"),
    ),
  };
}

export function readUserEncryptionSecretKeysFromDb(
  db: Database,
  userId: string | null,
  origin: string,
): Uint8Array[] {
  return readEnrolledDeviceCryptoFromDb(db, userId, origin)
    .userEncryptionSecretKeys;
}

export function readVoidedUpdateErrorsFromDb(db: Database): LoggedError[] {
  let rows: unknown[];
  try {
    rows = db
      .query(
        'SELECT "app_kind", "local_id", "document_id", "update_id", "stage", "message" FROM "document_void_updates" ORDER BY "voided_at", "rowid"',
      )
      .all();
  } catch {
    return [];
  }
  return rows.map((row) => ({
    cause: row,
    message: "Documents: sync update voided",
  }));
}

function parseEvidenceHashesJson(rawHashes: unknown): Record<string, string> {
  if (typeof rawHashes !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(rawHashes);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    const map: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") map[k] = v;
    }
    return map;
  } catch {
    return {};
  }
}

function parseSecurityIncidentRow(row: unknown): SecurityIncident | null {
  if (typeof row !== "object" || row === null) return null;
  const id = Reflect.get(row, "id");
  const code = Reflect.get(row, "code");
  const operation = Reflect.get(row, "operation");
  const objectKind = Reflect.get(row, "object_kind");
  const detectedAt = Reflect.get(row, "detected_at");
  const lastDetectedAt = Reflect.get(row, "last_detected_at");
  if (
    typeof id !== "string" ||
    typeof code !== "string" ||
    typeof operation !== "string" ||
    typeof objectKind !== "string" ||
    typeof detectedAt !== "string" ||
    typeof lastDetectedAt !== "string"
  ) {
    return null;
  }
  const trustDomain = Reflect.get(row, "trust_domain");
  const objectId = Reflect.get(row, "object_id");
  const organizationId = Reflect.get(row, "organization_id");
  const occurrenceCount = Reflect.get(row, "occurrence_count");
  return {
    code: toVerificationCode(code),
    detectedAt,
    evidenceHashes: parseEvidenceHashesJson(
      Reflect.get(row, "evidence_hashes"),
    ),
    id,
    lastDetectedAt,
    objectId: typeof objectId === "string" ? objectId : null,
    objectKind: toObjectKind(objectKind),
    occurrenceCount: typeof occurrenceCount === "number" ? occurrenceCount : 1,
    operation,
    organizationId: typeof organizationId === "string" ? organizationId : null,
    trustDomain: typeof trustDomain === "string" ? trustDomain : null,
  };
}

export function readSecurityIncidentsFromDb(db: Database): SecurityIncident[] {
  let rows: unknown[];
  try {
    rows = db
      .query(
        'SELECT "id", "trust_domain", "code", "operation", "object_kind", "object_id", "organization_id", "evidence_hashes", "detected_at", "last_detected_at", "occurrence_count" FROM "security_incidents" ORDER BY "detected_at", "rowid"',
      )
      .all();
  } catch {
    return [];
  }
  const incidents: SecurityIncident[] = [];
  for (const row of rows) {
    const parsed = parseSecurityIncidentRow(row);
    if (parsed) incidents.push(parsed);
  }
  return incidents;
}

export interface ForgedQueuedUpdateRow {
  readonly appKind: "container-metadata" | "documents";
  readonly end: string;
  readonly localId: string;
  readonly start: string;
  readonly updateData: string;
  readonly updateId: string;
}

export async function forgeQueuedUpdateSpansInDb(
  execSql: BunExecSql,
  forge: (span: { start: string; end: string }) => {
    start: string;
    end: string;
  },
  appKind: "container-metadata" | "documents",
): Promise<ForgedQueuedUpdateRow[]> {
  const rows = (
    await execSql(
      `SELECT id, local_id AS localId, update_id AS updateId,
              update_data AS updateData,
              partial_start_version_vector AS start,
              partial_end_version_vector AS end
         FROM document_history_updates
        WHERE app_kind = ? AND update_id IS NOT NULL`,
      [appKind],
    )
  ).flatMap(({ end, id, localId, start, updateData, updateId }) =>
    typeof end === "string" &&
    typeof id === "string" &&
    typeof localId === "string" &&
    typeof start === "string" &&
    typeof updateData === "string" &&
    typeof updateId === "string"
      ? [{ end, id, localId, start, updateData, updateId }]
      : [],
  );
  const forgedRows: ForgedQueuedUpdateRow[] = [];
  for (const row of rows) {
    const forged = forge({ end: row.end, start: row.start });
    await execSql(
      `UPDATE document_history_updates
          SET partial_start_version_vector = ?, partial_end_version_vector = ?
        WHERE id = ?`,
      [forged.start, forged.end, row.id],
    );
    forgedRows.push({
      appKind,
      end: forged.end,
      localId: row.localId,
      start: forged.start,
      updateData: row.updateData,
      updateId: row.updateId,
    });
  }
  return forgedRows;
}

export function readFailedDocumentLanesFromDb(
  db: Database,
): { key: string; lastError: string | null }[] {
  let rows: unknown[];
  try {
    rows = db
      .query(
        `SELECT "local_id", "sync_failure_message"
           FROM "documents"
          WHERE "app_kind" = 'documents'
            AND "sync_failure_message" IS NOT NULL
            AND ("sync_failure_code" IS NULL OR "sync_failure_code" NOT IN ('write_access_denied', 'foreign_document_create', 'document_remotely_purged', 'payload_too_large'))
          ORDER BY "local_id"`,
      )
      .all();
  } catch {
    return [];
  }
  const lanes: { key: string; lastError: string | null }[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const localId = Reflect.get(row, "local_id");
    const lastError = Reflect.get(row, "sync_failure_message");
    if (typeof localId === "string") {
      lanes.push({
        key: `documents:${localId}`,
        lastError: typeof lastError === "string" ? lastError : null,
      });
    }
  }
  return lanes;
}
