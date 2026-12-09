import {
  type CheckpointsSnapshotMessage,
  type ClientStorageSessionServiceClient,
  type SqlBatchRequestMessage,
  type SqlQueryMessage,
  type SqlValueMessage,
  type StorageCommandStepMessage,
  StorageStepStatus,
} from "@tearleads/core";
import type {
  CoLocatedCheckpointsSnapshot,
  CoLocatedCommandResult,
  CoLocatedDomainCommand,
} from "./protocol";

const MAX_TRAMPOLINE_STEPS = 16;

type SqliteBindScalar = string | number | bigint | Uint8Array | null;

/**
 * Minimal structural prepared statement handle compatible with `sqlite3.wasm`
 * `oo1.Stmt`.
 */
export interface CoLocatedSqliteStatement {
  bind(values: ReadonlyArray<SqliteBindScalar>): unknown;
  step(): boolean;
  reset(clearBindings?: boolean): unknown;
  finalize(): unknown;
}

/**
 * Minimal structural SQLite database handle compatible with `sqlite3.wasm`
 * `oo1.DB`. Keeping this structural lets `@tearleads/client-sdk/sqlite` stay
 * decoupled from how a host bundles `sqlite3.wasm`.
 */
export interface CoLocatedSqliteDatabase {
  exec(
    sql: string,
    options?: {
      bind?: ReadonlyArray<SqliteBindScalar>;
      columnNames?: string[];
      rowMode?: "array";
      resultRows?: unknown[][];
    },
  ): unknown;
  prepare?(sql: string): CoLocatedSqliteStatement;
  changes?(total?: boolean): number;
  close(): void;
}

type SqlValueInit =
  | { readonly value: { readonly case: "isNull"; readonly value: true } }
  | {
      readonly value: {
        readonly case: "integerValue";
        readonly value: bigint;
      };
    }
  | { readonly value: { readonly case: "realValue"; readonly value: number } }
  | { readonly value: { readonly case: "textValue"; readonly value: string } }
  | {
      readonly value: {
        readonly case: "blobValue";
        readonly value: Uint8Array;
      };
    };

interface EncodedSqlQueryResult {
  readonly columnNames: string[];
  readonly rows: Array<{ readonly values: SqlValueInit[] }>;
  readonly rowsAffected: bigint;
}

function decodeBindValue(message: SqlValueMessage): SqliteBindScalar {
  switch (message.value.case) {
    case "isNull":
    case undefined:
      return null;
    case "integerValue": {
      const val = message.value.value;
      if (
        val >= BigInt(Number.MIN_SAFE_INTEGER) &&
        val <= BigInt(Number.MAX_SAFE_INTEGER)
      ) {
        return Number(val);
      }
      return val;
    }
    case "realValue":
    case "textValue":
    case "blobValue":
      return message.value.value;
  }
}

function encodeColumnValue(raw: unknown): SqlValueInit {
  if (raw === null || raw === undefined) {
    return { value: { case: "isNull", value: true } };
  }
  if (typeof raw === "bigint") {
    return { value: { case: "integerValue", value: raw } };
  }
  if (typeof raw === "number") {
    return Number.isInteger(raw) && Number.isSafeInteger(raw)
      ? { value: { case: "integerValue", value: BigInt(raw) } }
      : { value: { case: "realValue", value: raw } };
  }
  if (typeof raw === "string") {
    return { value: { case: "textValue", value: raw } };
  }
  if (raw instanceof Uint8Array) {
    return { value: { case: "blobValue", value: raw } };
  }
  if (ArrayBuffer.isView(raw)) {
    return {
      value: {
        case: "blobValue",
        value: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      },
    };
  }
  throw new Error(
    `Unsupported SQLite column value type crossing co-located bridge: ${typeof raw}`,
  );
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function readChanges(db: CoLocatedSqliteDatabase): bigint {
  return typeof db.changes === "function" ? BigInt(db.changes(false)) : 0n;
}

function executePreparedBatchQuery(
  db: CoLocatedSqliteDatabase,
  query: SqlQueryMessage,
): EncodedSqlQueryResult {
  let totalChanges = 0n;
  if (typeof db.prepare === "function") {
    const stmt = db.prepare(query.sql);
    try {
      for (const row of query.batchBindings) {
        stmt.bind(row.values.map(decodeBindValue));
        while (stmt.step()) {
          // Batched DML statements discard any incidental rows.
        }
        stmt.reset(true);
        totalChanges += readChanges(db);
      }
    } finally {
      stmt.finalize();
    }
  } else {
    for (const row of query.batchBindings) {
      db.exec(query.sql, { bind: row.values.map(decodeBindValue) });
      totalChanges += readChanges(db);
    }
  }
  return { columnNames: [], rows: [], rowsAffected: totalChanges };
}

const NON_DML_STATEMENT_PATTERN = /^\s*(SELECT|PRAGMA|CREATE|DROP|EXPLAIN)\b/i;

function executeSingleQuery(
  db: CoLocatedSqliteDatabase,
  query: SqlQueryMessage,
): EncodedSqlQueryResult {
  const columnNames: string[] = [];
  const resultRows: unknown[][] = [];
  const bind =
    query.bindings.length > 0 ? query.bindings.map(decodeBindValue) : undefined;
  db.exec(query.sql, {
    ...(bind !== undefined ? { bind } : {}),
    columnNames,
    resultRows,
    rowMode: "array",
  });
  return {
    columnNames,
    rows: resultRows.map((row) => ({ values: row.map(encodeColumnValue) })),
    rowsAffected: NON_DML_STATEMENT_PATTERN.test(query.sql)
      ? 0n
      : readChanges(db),
  };
}

/**
 * Executes a `SqlBatchRequestMessage` synchronously on `db` inside the
 * co-located worker, preparing multi-row `batchBindings` statements once and
 * wrapping transactional batches in `BEGIN ... COMMIT` with automatic
 * `ROLLBACK` on any failure.
 */
export function executeSqlBatchSync(
  db: CoLocatedSqliteDatabase,
  batch: SqlBatchRequestMessage,
) {
  let beganTransaction = false;
  try {
    if (batch.transactional) {
      db.exec("BEGIN");
      beganTransaction = true;
    }

    const results = batch.queries.map((query) =>
      query.batchBindings.length > 0
        ? executePreparedBatchQuery(db, query)
        : executeSingleQuery(db, query),
    );

    if (beganTransaction) {
      db.exec("COMMIT");
      beganTransaction = false;
    }

    return {
      batchId: batch.batchId,
      errorMessage: "",
      ok: true,
      results,
    };
  } catch (error: unknown) {
    if (beganTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // SQLite may have already auto-rolled back on a constraint/I/O abort.
      }
    }
    return {
      batchId: batch.batchId,
      errorMessage: describeError(error),
      ok: false,
      results: [],
    };
  }
}

type ProtoStorageCommandInit = NonNullable<
  Parameters<ClientStorageSessionServiceClient["beginStorageCommand"]>[0]
>["command"];

function requireSafeIntegerBigInt(value: number, fieldName: string): bigint {
  if (!Number.isSafeInteger(value)) {
    throw new Error(
      `Checkpoint ${fieldName} must be a safe integer; received ${String(value)}.`,
    );
  }
  return BigInt(value);
}

function toProtoCommand(
  command: CoLocatedDomainCommand,
): ProtoStorageCommandInit {
  switch (command.method) {
    case "ensureSchema":
      return { command: { case: "ensureSchema", value: {} } };
    case "upsertCheckpoints":
      return {
        command: {
          case: "upsertCheckpoints",
          value: {
            entries: command.entries.map((entry) => ({
              key: entry.key,
              updatedAtMs: requireSafeIntegerBigInt(
                entry.updatedAtMs,
                "updatedAtMs",
              ),
              valueText: entry.valueText,
              version: requireSafeIntegerBigInt(entry.version, "version"),
            })),
          },
        },
      };
    case "querySnapshot":
      return {
        command: {
          case: "querySnapshot",
          value: { keyPrefix: command.keyPrefix ?? "" },
        },
      };
    case "deleteCheckpoint":
      return {
        command: {
          case: "deleteCheckpoint",
          value: { key: command.key },
        },
      };
  }
}

function decodeSnapshot(
  snapshot: CheckpointsSnapshotMessage | undefined,
  fallbackRevision: number,
): CoLocatedCheckpointsSnapshot {
  if (!snapshot) {
    return { entries: [], revision: fallbackRevision, totalCount: 0 };
  }
  return {
    entries: snapshot.entries.map((entry) => ({
      key: entry.key,
      updatedAtMs: Number(entry.updatedAtMs),
      valueText: entry.valueText,
      version: Number(entry.version),
    })),
    revision: Number(snapshot.revision),
    totalCount: Number(snapshot.totalCount),
  };
}

function requireStep(
  step: StorageCommandStepMessage | undefined,
): StorageCommandStepMessage {
  if (!step) {
    throw new Error("ClientStorageSessionService returned an empty step.");
  }
  return step;
}

function countBatchStatements(batch: SqlBatchRequestMessage): number {
  let count = 0;
  for (const query of batch.queries) {
    count += Math.max(1, query.batchBindings.length);
  }
  return count;
}

function abortPendingBatchBestEffort(params: {
  readonly batchId: bigint | null;
  readonly client: ClientStorageSessionServiceClient;
  readonly error: unknown;
  readonly scopeKey: string;
  readonly sessionId: bigint;
}): void {
  if (params.batchId === null) {
    return;
  }
  try {
    params.client.resumeStorageCommand({
      outcome: {
        batchId: params.batchId,
        errorMessage: describeError(params.error),
        ok: false,
        results: [],
      },
      scopeKey: params.scopeKey,
      sessionId: params.sessionId,
    });
  } catch {
    // Best-effort reset so the Rust session returns to Idle.
  }
}

function decodeCompletedStep(
  step: StorageCommandStepMessage,
  sqlBatchCount: number,
  sqlStatementCount: number,
): CoLocatedCommandResult {
  const revision = Number(step.revision);
  return {
    dirtySlices: [...step.dirtySlices],
    revision,
    snapshot: decodeSnapshot(step.checkpointsSnapshot, revision),
    sqlBatchCount,
    sqlStatementCount,
  };
}

/**
 * Synchronously drives one coarse domain command through the Rust
 * `ClientStorageSessionService` state machine and the co-located SQLite
 * database with zero `await`, zero SQL `postMessage`, and zero
 * `TransactionLease`.
 */
export function driveStorageCommandSync(params: {
  readonly client: ClientStorageSessionServiceClient;
  readonly db: CoLocatedSqliteDatabase;
  readonly scopeKey: string;
  readonly sessionId: bigint;
  readonly command: CoLocatedDomainCommand;
  readonly executeBatch?: (
    db: CoLocatedSqliteDatabase,
    batch: SqlBatchRequestMessage,
  ) => ReturnType<typeof executeSqlBatchSync>;
}): CoLocatedCommandResult {
  const runBatch = params.executeBatch ?? executeSqlBatchSync;
  let step = requireStep(
    params.client.beginStorageCommand({
      command: toProtoCommand(params.command),
      scopeKey: params.scopeKey,
      sessionId: params.sessionId,
    }).step,
  );

  let sqlBatchCount = 0;
  let sqlStatementCount = 0;
  let pendingBatchId: bigint | null = null;

  try {
    for (let iteration = 0; iteration < MAX_TRAMPOLINE_STEPS; iteration += 1) {
      if (step.status === StorageStepStatus.COMPLETED) {
        return decodeCompletedStep(step, sqlBatchCount, sqlStatementCount);
      }
      if (step.status === StorageStepStatus.FAILED) {
        throw new Error(
          step.errorMessage || "Co-located storage command failed.",
        );
      }
      if (step.status !== StorageStepStatus.NEED_SQL || !step.sqlBatch) {
        throw new Error(
          `Unexpected storage command step status: ${String(step.status)}`,
        );
      }

      pendingBatchId = step.sqlBatch.batchId;
      sqlBatchCount += 1;
      sqlStatementCount += countBatchStatements(step.sqlBatch);
      const outcome = runBatch(params.db, step.sqlBatch);

      step = requireStep(
        params.client.resumeStorageCommand({
          outcome,
          scopeKey: params.scopeKey,
          sessionId: params.sessionId,
        }).step,
      );
      pendingBatchId = null;
    }

    pendingBatchId =
      step.status === StorageStepStatus.NEED_SQL && step.sqlBatch
        ? step.sqlBatch.batchId
        : null;
    throw new Error(
      `Co-located storage command exceeded ${MAX_TRAMPOLINE_STEPS} trampoline steps.`,
    );
  } catch (error: unknown) {
    abortPendingBatchBestEffort({
      batchId: pendingBatchId,
      client: params.client,
      error,
      scopeKey: params.scopeKey,
      sessionId: params.sessionId,
    });
    throw error;
  }
}
