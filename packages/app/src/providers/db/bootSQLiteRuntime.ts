import {
  createExecSql,
  type DatabasePersistenceMode,
  type ExecSqlClientLike,
  ensureLocalSchemaMigrated,
  isDatabaseTransactionBusyError,
  isLocalSchemaMigrationLockTimeoutError,
  requestPersistentStorage,
  type SQLiteRuntime,
} from "@tearleads/client-sdk/sqlite";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import {
  clearWorkerStorageWipePending,
  isWorkerStorageWipePending,
} from "../device-reset/deviceReset";
import { dumpDatabaseCharacteristics } from "./dumpDatabaseCharacteristics";
import type { ResolveSqliteCipherKey } from "./sqliteCipherKey";

/**
 * Upper bound on a single boot worker round-trip (database init and the
 * readability probe).
 *
 * Every runtime *teardown* path is already time-bounded, but the *boot*
 * round-trips were not — so when a new identity's database is spawned right after
 * the previous one is torn down, a teardown/respawn race in the cross-tab worker
 * layer can leave the owner worker never answering `init`. The boot promise then
 * settles to neither "ready" nor "error", `waitForReadySQLiteRuntime` waits
 * forever, and the app hangs keyless with no recovery — the Android
 * identity-creation hang (initial identity boots, creating a second stalls
 * silently). Racing each worker round-trip against this timeout turns that silent
 * hang into an ordinary boot rejection, which the managed runtime already
 * recovers from by tearing the stuck worker down and re-spawning a fresh one.
 *
 * Generous on purpose: a fresh database normally boots in well under a second, so
 * 15s never trips a slow-but-valid cold boot yet still bounds a true hang.
 */
const SQLITE_BOOT_ROUNDTRIP_TIMEOUT_MS = 15_000;

// Stable marker on the thrown message so recovery can tell a transient boot
// timeout (retryable — tear the stuck worker down and re-spawn) apart from a
// genuine init failure.
const BOOT_ROUNDTRIP_TIMEOUT_ERROR_PREFIX = "SQLite boot round-trip";

/**
 * Whether a boot error is one of the {@link withBootRoundTripTimeout} timeouts —
 * i.e. a worker round-trip that never answered, the signature of the
 * teardown/respawn race — rather than a real init/decrypt failure.
 */
export function isBootRoundTripTimeoutError(error: unknown): boolean {
  const message = unknownErrorMessage(error);
  return message.startsWith(BOOT_ROUNDTRIP_TIMEOUT_ERROR_PREFIX);
}

/**
 * Reject if `operation` has not settled within {@link SQLITE_BOOT_ROUNDTRIP_TIMEOUT_MS}.
 * The abandoned operation stays pending — harmless, the stuck worker is torn down
 * on the recovery re-spawn — while the timer is always cleared so a fast success
 * leaves nothing behind.
 */
async function withBootRoundTripTimeout<T>(
  operation: Promise<T>,
  step: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
          reject(
            new Error(
              `${BOOT_ROUNDTRIP_TIMEOUT_ERROR_PREFIX}: ${step} timed out after ${SQLITE_BOOT_ROUNDTRIP_TIMEOUT_MS}ms.`,
            ),
          );
        }, SQLITE_BOOT_ROUNDTRIP_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timeoutId);
  }
}

// Forces a read of page 1 (the encrypted SQLite header page) so a wrong/rotated
// cipher key surfaces NOW as SQLITE_NOTADB, while the boot promise can still
// react to it (wipe + recreate). dumpDatabaseCharacteristics below is best-effort
// and swallows errors, so it cannot be the readability gate: without this probe a
// key/db desync slips past boot and throws later — during schema creation or the first
// query — as an uncaught rejection. sqlite_master lives on page 1, so reading it
// decrypts the header and fails here on a key mismatch.
async function assertDatabaseReadable(
  client: ExecSqlClientLike,
): Promise<void> {
  const execSql = createExecSql(client);
  await execSql("SELECT count(*) FROM sqlite_master");
}

const BUSY_RETRY_PAUSE_MS = 100;
const DATABASE_OWNER_CHANGED_MESSAGE =
  "The database owner tab changed; retry the request.";
const MAX_INIT_OWNER_CHANGE_RETRIES = 2;

function isDatabaseOwnerChangedError(error: unknown): boolean {
  return unknownErrorMessage(error).includes(DATABASE_OWNER_CHANGED_MESSAGE);
}

// An unbound client that dispatched init right as an unloading tab released
// the cross-tab owner lock gets rejected once this tab takes ownership. The
// client remains unbound on the new local owner, so a bounded immediate retry
// (no backoff needed: the error only fires after the new local owner already
// holds the lock) heals the reload handoff without surfacing a boot error.
async function initializeSQLiteClientWithOwnerRetry(
  runtime: SQLiteRuntime,
  params: {
    readonly dbName: string;
    readonly key: string;
    readonly persistence: DatabasePersistenceMode;
  },
  log: (message: string) => void,
  options?: Pick<BootSQLiteRuntimeOptions, "isCurrent">,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await withBootRoundTripTimeout(
        runtime.client.init({
          dbName: params.dbName,
          cipher: "chacha20",
          key: params.key,
          persistence: params.persistence,
        }),
        "database initialization",
      );
      return;
    } catch (error) {
      if (
        attempt >= MAX_INIT_OWNER_CHANGE_RETRIES ||
        !isDatabaseOwnerChangedError(error) ||
        !isBootStillCurrent(options)
      ) {
        throw error;
      }
      log(
        "Database owner tab changed during initialization; retrying against the new owner.",
      );
    }
  }
}

export interface BootSQLiteRuntimeOptions {
  /** Whether this boot attempt still owns the active runtime. */
  readonly isCurrent?: (() => boolean) | undefined;
  /** Override for tests; production uses the SDK's default lock wait bound. */
  readonly lockWaitTimeoutMs?: number | undefined;
  /** Surfaces a visible retrying state while another tab holds the database. */
  readonly onWaitingForAnotherTab?: ((waiting: boolean) => void) | undefined;
}

function isBootContentionError(error: unknown): boolean {
  return (
    isDatabaseTransactionBusyError(error) ||
    isLocalSchemaMigrationLockTimeoutError(error)
  );
}

function bootContentionMessage(error: unknown, label: string): string {
  return isLocalSchemaMigrationLockTimeoutError(error)
    ? `Another tab holds the local schema migration lock during ${label}; retrying.`
    : `Another tab held a database transaction during ${label}; retrying.`;
}

function isBootStillCurrent(
  options?: Pick<BootSQLiteRuntimeOptions, "isCurrent">,
): boolean {
  return options?.isCurrent ? options.isCurrent() : true;
}

async function pauseBeforeContentionRetry(
  error: unknown,
  label: string,
  log: (message: string) => void,
  options?: Pick<BootSQLiteRuntimeOptions, "isCurrent">,
): Promise<void> {
  log(bootContentionMessage(error, label));
  // The SDK's worker and migration lock each wait out their own bound; a
  // host worker or mock that refuses at once must not spin in a tight loop.
  await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_PAUSE_MS));
  if (!isBootStillCurrent(options)) {
    throw error;
  }
}

/**
 * Run a boot step again each time another tab's transaction or migration lock
 * holds it off.
 *
 * The worker refuses a statement that waited its transaction lease's bound
 * while another connection held a transaction, and the local schema migration
 * check aborts its Web Lock wait at its bound when another tab holds the lock
 * (for example, during a backup restore). Neither ran this connection's step,
 * so the step can simply run again while surfacing a visible retrying state
 * instead of failing boot onto an error screen.
 */
async function retryWhileAnotherTabHoldsDatabase<T>(
  step: () => Promise<T>,
  label: string,
  log: (message: string) => void,
  options?: Pick<
    BootSQLiteRuntimeOptions,
    "isCurrent" | "onWaitingForAnotherTab"
  >,
): Promise<T> {
  let waiting = false;
  try {
    for (;;) {
      if (!isBootStillCurrent(options)) {
        throw new Error(`SQLite boot superseded before ${label}.`);
      }
      try {
        return await step();
      } catch (error) {
        if (!isBootContentionError(error) || !isBootStillCurrent(options)) {
          throw error;
        }
        if (!waiting) {
          waiting = true;
          options?.onWaitingForAnotherTab?.(true);
        }
        await pauseBeforeContentionRetry(error, label, log, options);
      }
    }
  } finally {
    if (waiting) {
      options?.onWaitingForAnotherTab?.(false);
    }
  }
}

function describeBootError(
  error: unknown,
  visited = new Set<unknown>(),
): string {
  if (error instanceof Error) {
    if (visited.has(error)) {
      return "[Circular Error]";
    }
    visited.add(error);
    const cause =
      error.cause === undefined
        ? ""
        : ` (cause: ${describeBootError(error.cause, visited)})`;
    return `${error.name}: ${error.message}${cause}`;
  }
  return String(error);
}

// Best-effort: a denied, unsupported, or failed durability request is only
// logged, so it never bricks a browser that refuses persist().
async function requestDurableStorage(
  persistence: DatabasePersistenceMode,
  log: (message: string) => void,
): Promise<void> {
  try {
    const result = await requestPersistentStorage({
      databasePersistence: persistence,
      requestPersistentStorage: true,
    });
    if (result !== "persisted") {
      log(
        `Warning: durable storage not granted (${result}); local data and its encryption keyring may be evicted.`,
      );
    }
  } catch (error) {
    log(
      `Warning: failed to request durable storage: ${unknownErrorMessage(error)}`,
    );
  }
}

// A device reset could not reach OPFS from the main thread (WKWebView), so the
// page's first worker wipes it before opening anything. The flag stays until
// the wipe succeeds, so a failed boot retries it.
async function finishDeviceResetStorageWipe(
  runtime: SQLiteRuntime,
  log: (message: string) => void,
): Promise<void> {
  try {
    await withBootRoundTripTimeout(
      runtime.client.wipeStorage(),
      "device reset storage wipe",
    );
  } catch (error) {
    log(
      `Failed to wipe storage for the device reset: ${describeBootError(error)}`,
    );
    throw error;
  }
  clearWorkerStorageWipePending();
  log("Wiped storage for the device reset");
}

// Opens the SQLite database for the given name and applies the cipher key, then
// reports the mounted database's shape before features lazily create tables.
export async function bootSQLiteRuntime(
  runtime: SQLiteRuntime,
  dbName: string,
  persistence: DatabasePersistenceMode,
  resolveCipherKey: ResolveSqliteCipherKey,
  log: (message: string) => void,
  options?: BootSQLiteRuntimeOptions,
) {
  const backend = persistence === "memory" ? "in-memory" : "persistent OPFS";
  log("Loading SQLite3 WASM module...");
  log(`Initializing database: ${dbName} (${backend})`);

  if (isWorkerStorageWipePending()) {
    await finishDeviceResetStorageWipe(runtime, log);
  }

  if (persistence !== "memory") {
    // Request durable storage BEFORE the first write. A granted persistence
    // request exempts the origin's storage bucket — the OPFS database AND its
    // sibling keyring stores (the IndexedDB wrapping key + localStorage manifest)
    // — from eviction. Eviction of the keyring while the OPFS db survives re-mints
    // a fresh root and is the primary cause of a later key/db desync
    // (SQLITE_NOTADB). Not awaited: Firefox asks the user and leaves persist()
    // pending until they answer, which would stall boot indefinitely. A grant
    // that arrives later covers the whole bucket, including data written since.
    void requestDurableStorage(persistence, log);
  }

  let key: string;
  try {
    // resolveCipherKey bounds its own keyring derivation (see
    // createSqliteCipherKeyResolver) and rejects with a plain, non-round-trip
    // error on a keyring/IndexedDB hang — so a timeout fails the boot (the caller
    // restores the previous identity, reusing the worker) rather than triggering a
    // worker respawn, and the resolver's serialized queue advances instead of
    // stranding rollback and retries behind an abandoned operation.
    key = await resolveCipherKey();
  } catch (error) {
    log(`Failed to resolve SQLite cipher key: ${describeBootError(error)}`);
    throw error;
  }

  try {
    await initializeSQLiteClientWithOwnerRetry(
      runtime,
      { dbName, key, persistence },
      log,
      options,
    );
  } catch (error) {
    log(`Failed to initialize SQLite client: ${describeBootError(error)}`);
    throw error;
  }

  // Persistent databases decrypt their existing on-disk bytes with the resolved
  // key; verify they are readable before declaring boot a success so a key
  // mismatch is recoverable rather than fatal-later. In-memory databases are
  // freshly created and cannot be key-mismatched, so skip the probe.
  if (persistence !== "memory") {
    try {
      await retryWhileAnotherTabHoldsDatabase(
        () =>
          withBootRoundTripTimeout(
            assertDatabaseReadable(runtime.client),
            "database readability check",
          ),
        "the readability check",
        log,
        options,
      );
    } catch (error) {
      log(`Failed to verify SQLite database: ${describeBootError(error)}`);
      throw error;
    }
  }

  // Migrate before any feature runs, so no transaction a feature opens can
  // contain the migration: the SDK's cross-tab migration lock ends when the
  // migration commits, which inside an open transaction is not yet durable.
  try {
    // A refusal or migration-lock timeout can only reach this check before it
    // holds a transaction, so the whole migration runs again; it records itself
    // only once it commits.
    await retryWhileAnotherTabHoldsDatabase(
      async () => {
        const execSql = createExecSql(runtime.client);
        await ensureLocalSchemaMigrated(execSql, undefined, {
          lockWaitTimeoutMs: options?.lockWaitTimeoutMs,
        });
      },
      "the schema migration",
      log,
      options,
    );
  } catch (error) {
    log(`Failed to migrate the local database: ${describeBootError(error)}`);
    throw error;
  }

  // Report the mounted database's shape before features lazily create tables.
  await dumpDatabaseCharacteristics(runtime.client, log);
}
