import {
  type ExecSql,
  hasCompletedConnectionOnce,
  markCompletedConnectionOnce,
  rollbackSqlSavepoint,
  runSerializedSqlMutation,
} from "../sqlExec";
import {
  assertLocalSchemaMigrations,
  type LocalSchemaMigration,
  type LocalSchemaMigrationContext,
  type LocalSchemaStep,
  localSchemaMigrations,
} from "./localSchemaMigrations";
import {
  classifyLocalSchema,
  type LocalSchemaState,
  localSchemaStateError,
  parseLocalSchemaLedger,
} from "./localSchemaState";

/** The ledger table; a local backup carries it like any other table. */
export const LOCAL_SCHEMA_MIGRATIONS_TABLE = "local_schema_migrations";

/**
 * The local schema migration ledger: one row per recorded step of
 * `localSchemaMigrations`, the baseline included. A database whose ledger runs
 * past this build's newest step is refused as ahead, and one that names a
 * different step at some version is refused as diverged (`localSchemaState`).
 *
 * Columns:
 * - `version`: The step's number. Steps are numbered from 1 (the baseline)
 *   without gaps.
 * - `name`: The step's name, in lowercase snake_case.
 * - `applied_at`: When the step was recorded, in milliseconds since the
 *   epoch. A fresh database records every step at creation without running
 *   it.
 */
export const LOCAL_SCHEMA_MIGRATIONS_DDL = `CREATE TABLE IF NOT EXISTS "${LOCAL_SCHEMA_MIGRATIONS_TABLE}" ("version" INTEGER PRIMARY KEY NOT NULL, "name" TEXT NOT NULL, "applied_at" INTEGER NOT NULL)`;
const SAVEPOINT = "local_schema_migration";
const ENSURE_KEY = "local-schema-migrations";

type VerifyLocalSchema = (execSql: ExecSql) => Promise<void>;

interface MigrateLocalSchemaOptions {
  readonly migrations?: ReadonlyArray<LocalSchemaMigration>;
  readonly now?: () => number;
  /**
   * Runs after the steps, before they commit: a throw undoes every step and
   * ledger row, so a refused database is left exactly as it was found.
   */
  readonly verify?: VerifyLocalSchema;
  /** The caller already holds {@link withLocalSchemaMigrationLock}. */
  readonly crossTabLockHeld?: boolean;
  /**
   * Upper bound (ms) for waiting on the cross-tab migration Web Lock when
   * `crossTabLockHeld` is not set. Defaults to
   * {@link LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MS}.
   */
  readonly lockWaitTimeoutMs?: number | undefined;
}

/**
 * Default upper bound on waiting for the cross-tab migration Web Lock. Matches
 * the worker transaction lease wait bound so a booting tab surfaces a retrying
 * state instead of hanging indefinitely behind another tab's backup restore.
 */
export const LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MS = 5_000;

export const LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MESSAGE =
  "Timed out waiting for the local schema migration lock; another tab may be restoring or migrating the database.";

export class LocalSchemaMigrationLockTimeoutError extends Error {
  readonly waitTimeoutMs: number;

  constructor(waitTimeoutMs: number) {
    super(
      `${LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MESSAGE} (${waitTimeoutMs}ms)`,
    );
    this.name = "LocalSchemaMigrationLockTimeoutError";
    this.waitTimeoutMs = waitTimeoutMs;
  }
}

/**
 * Whether `error` (or any wrapped `cause`) is a bounded timeout waiting for
 * the cross-tab local schema migration lock.
 */
export function isLocalSchemaMigrationLockTimeoutError(
  error: unknown,
): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (
      current instanceof LocalSchemaMigrationLockTimeoutError ||
      current.name === "LocalSchemaMigrationLockTimeoutError" ||
      current.message.includes(LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MESSAGE)
    ) {
      return true;
    }
    current = current.cause;
  }
  return false;
}

// Whether the ledger exists and whether any other user table does: a
// database with neither is fresh, one with only the latter predates the
// ledger. A database that already has the ledger costs one more read.
async function readLocalSchema(execSql: ExecSql): Promise<{
  readonly ledger: LocalSchemaStep[] | null;
  readonly hasUserTables: boolean;
}> {
  const [catalog] = await execSql(
    `SELECT
       coalesce(sum(lower(name) = ?), 0) AS ledger_tables,
       coalesce(sum(lower(name) <> ?), 0) AS user_tables
     FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
    [LOCAL_SCHEMA_MIGRATIONS_TABLE, LOCAL_SCHEMA_MIGRATIONS_TABLE],
  );
  const { ledger_tables: ledgerTables, user_tables: userTables } =
    catalog ?? {};
  const rows =
    Number(ledgerTables) > 0
      ? await execSql(
          `SELECT version, name FROM "${LOCAL_SCHEMA_MIGRATIONS_TABLE}"`,
        )
      : [];
  return {
    hasUserTables: Number(userTables) > 0,
    ledger: parseLocalSchemaLedger(rows),
  };
}

// Inlined rather than bound, so one worker message carries the ledger DDL and
// its rows: versions are integers and step names are checked snake_case.
function recordStepsSql(
  steps: ReadonlyArray<LocalSchemaStep>,
  appliedAt: number,
): string[] {
  if (steps.length === 0) return [];
  const values = steps.map(({ name, version }) => {
    if (!/^[a-z0-9_]+$/.test(name) || !Number.isSafeInteger(version)) {
      throw new Error(`Local schema step ${version} cannot be recorded`);
    }
    return `(${version}, '${name}', ${Math.trunc(appliedAt)})`;
  });
  return [
    `INSERT INTO "${LOCAL_SCHEMA_MIGRATIONS_TABLE}" (version, name, applied_at) VALUES ${values.join(", ")}`,
  ];
}

function migrationContext(execSql: ExecSql): LocalSchemaMigrationContext {
  return {
    hasTable: async (name) =>
      (
        await execSql(
          "SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND lower(name) = lower(?)",
          [name],
        )
      ).length > 0,
  };
}

// Runs the pending steps in a savepoint: a throw from a step or from `verify`
// rolls back every step and ledger row of this run.
async function applyPendingSteps(
  execSql: ExecSql,
  state: Extract<LocalSchemaState, { status: "legacy" | "behind" }>,
  now: () => number,
  verify: VerifyLocalSchema,
): Promise<void> {
  const baseline = state.status === "legacy" ? state.record : [];
  try {
    // Inside the try: a conflicting baseline row (another connection recorded
    // it first) must still roll back and release this savepoint.
    await execSql(
      [
        `SAVEPOINT ${SAVEPOINT}`,
        LOCAL_SCHEMA_MIGRATIONS_DDL,
        ...recordStepsSql(baseline, now()),
      ].join(";\n"),
    );
    const context = migrationContext(execSql);
    for (const migration of state.pending) {
      await migration.up(execSql, context);
      await execSql(recordStepsSql([migration], now()).join(""));
    }
    await verify(execSql);
    await execSql(`RELEASE SAVEPOINT ${SAVEPOINT}`);
  } catch (error) {
    await rollbackSqlSavepoint(execSql, SAVEPOINT).catch(() => undefined);
    throw error;
  }
}

async function applyLocalSchemaState(
  execSql: ExecSql,
  state: LocalSchemaState,
  now: () => number,
  verify: VerifyLocalSchema,
): Promise<void> {
  if (state.status === "fresh") {
    // No user tables yet, so there is nothing to roll back and `verify` has
    // no table to refuse: the ledger and its rows travel in one message.
    await execSql(
      [
        LOCAL_SCHEMA_MIGRATIONS_DDL,
        ...recordStepsSql(state.record, now()),
      ].join(";\n"),
    );
    await verify(execSql);
    return;
  }
  if (state.status === "legacy" || state.status === "behind") {
    await applyPendingSteps(execSql, state, now, verify);
  }
}

const CROSS_TAB_MIGRATION_LOCK = "tearleads-local-schema-migration";

function webLocks(): LockManager | null {
  if (typeof navigator !== "object" || navigator === null) return null;
  const { locks } = navigator;
  return typeof locks?.request === "function" ? locks : null;
}

/**
 * Holds the cross-tab migration lock while `run` executes. Browser tabs share
 * one worker handle but not their mutation queues. The worker's transaction
 * lease keeps a tab's statements out of another tab's open transaction, but a
 * migration check reads the ledger before its savepoint opens, so two tabs
 * could both read it as behind; every migration check waits on this Web Lock
 * instead. A caller that rewrites the schema in its own transaction (a backup
 * restore) holds it from BEGIN through COMMIT and passes `crossTabLockHeld` to
 * the migration it runs inside. Take the connection's mutation lock first.
 * Hosts without Web Locks have no second tab on the handle.
 *
 * When `waitTimeoutMs` is given, waiting to *acquire* the lock is aborted with
 * {@link LocalSchemaMigrationLockTimeoutError} once that bound elapses; once
 * acquired, the running callback is never aborted.
 */
export async function withLocalSchemaMigrationLock<T>(
  run: () => Promise<T>,
  options?: { readonly waitTimeoutMs?: number | undefined },
): Promise<T> {
  const locks = webLocks();
  if (!locks) {
    return run();
  }
  const waitTimeoutMs = options?.waitTimeoutMs;
  if (
    waitTimeoutMs === undefined ||
    !Number.isFinite(waitTimeoutMs) ||
    waitTimeoutMs <= 0
  ) {
    return locks.request(CROSS_TAB_MIGRATION_LOCK, run);
  }

  const controller = new AbortController();
  let acquired = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    if (!acquired) {
      timedOut = true;
      controller.abort(new LocalSchemaMigrationLockTimeoutError(waitTimeoutMs));
    }
  }, waitTimeoutMs);

  try {
    return await locks.request(
      CROSS_TAB_MIGRATION_LOCK,
      { signal: controller.signal },
      async () => {
        acquired = true;
        timedOut = false;
        clearTimeout(timer);
        return run();
      },
    );
  } catch (error) {
    if (timedOut && !acquired) {
      throw new LocalSchemaMigrationLockTimeoutError(waitTimeoutMs);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function runUnderHeldLock<T>(run: () => Promise<T>): Promise<T> {
  return run();
}

/**
 * Brings the local database to this build's schema version. Pending steps,
 * their ledger rows, and `verify` commit together or not at all; a database
 * written by a newer build, or with a foreign history, is refused before any
 * change. Another connection that migrates first wins: a run that fails
 * because the ledger is already complete accepts it.
 */
export async function migrateLocalSchema(
  execSql: ExecSql,
  options: MigrateLocalSchemaOptions = {},
): Promise<LocalSchemaState> {
  const migrations = options.migrations ?? localSchemaMigrations;
  const now = options.now ?? Date.now;
  const verify = options.verify ?? (async () => {});
  assertLocalSchemaMigrations(migrations);
  const lockWaitTimeoutMs =
    options.lockWaitTimeoutMs ?? LOCAL_SCHEMA_MIGRATION_LOCK_TIMEOUT_MS;
  const withLock = options.crossTabLockHeld
    ? runUnderHeldLock
    : <T>(run: () => Promise<T>) =>
        withLocalSchemaMigrationLock(run, { waitTimeoutMs: lockWaitTimeoutMs });
  // The connection's mutation lock first, then the Web Lock: a table ensure
  // already holds the former when it migrates, so the reverse order could
  // deadlock against a direct call on the same connection.
  return runSerializedSqlMutation(execSql, (lockedExecSql) =>
    withLock(async () => {
      const read = async () =>
        classifyLocalSchema({
          ...(await readLocalSchema(lockedExecSql)),
          migrations,
        });
      const state = await read();
      const error = localSchemaStateError(state);
      if (error) throw error;
      if (state.status === "current") {
        await verify(lockedExecSql);
        return state;
      }
      try {
        await applyLocalSchemaState(lockedExecSql, state, now, verify);
        return state;
      } catch (applyError) {
        const settled = await read().catch(() => null);
        if (settled?.status !== "current") throw applyError;
        await verify(lockedExecSql);
        return settled;
      }
    }),
  );
}

/**
 * Runs {@link migrateLocalSchema} once per connection, then `verify` on every
 * call. Every table ensure calls it first, so no feature reads or creates a
 * table before the database reaches this build's version, and an ensure that
 * refuses the migrated shape leaves no ledger or step behind.
 * `resetConnectionSchemaMemo` (a backup restore) makes the next ensure
 * migrate again.
 */
export async function ensureLocalSchemaMigrated(
  execSql: ExecSql,
  verify: VerifyLocalSchema = async () => {},
  options?: { readonly lockWaitTimeoutMs?: number | undefined },
): Promise<void> {
  if (hasCompletedConnectionOnce(execSql, ENSURE_KEY)) {
    await verify(execSql);
    return;
  }
  await migrateLocalSchema(execSql, {
    lockWaitTimeoutMs: options?.lockWaitTimeoutMs,
    verify,
  });
  markCompletedConnectionOnce(execSql, ENSURE_KEY);
}

/**
 * Refuses ledger rows (a backup's copy of the ledger table) that this build
 * could not open: a newer version or a foreign history. No rows means the
 * backup predates the ledger and restores at the baseline.
 */
export function assertRestorableLocalSchemaLedger(
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
): void {
  const error = localSchemaStateError(
    classifyLocalSchema({
      hasUserTables: true,
      ledger: parseLocalSchemaLedger(rows),
      migrations: localSchemaMigrations,
    }),
  );
  if (error) throw error;
}
