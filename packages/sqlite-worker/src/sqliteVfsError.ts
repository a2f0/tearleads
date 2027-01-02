import type { Sqlite3Static } from "@tearleads/sqlite-instance";

let lastSqliteVfsError: unknown;

function isQuotaExceededLike(value: unknown): boolean {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const name = Reflect.get(value, "name");
  if (name === "QuotaExceededError" || name === "NS_ERROR_DOM_QUOTA_REACHED") {
    return true;
  }
  const code = Reflect.get(value, "code");
  return code === 22 || code === 1014;
}

function selectVfsErrorFromArgs(args: readonly unknown[]): unknown {
  let fallback: unknown;
  for (const arg of args) {
    if (isQuotaExceededLike(arg)) {
      return arg;
    }
    if (
      fallback === undefined &&
      (arg instanceof Error || (typeof arg === "object" && arg !== null))
    ) {
      fallback = arg;
    }
  }
  return fallback;
}

/**
 * Records the most recent synchronous VFS error logged through
 * `sqlite3.config.error` (for example, `opfs-sahpool` `xWrite` catching
 * `QuotaExceededError` and converting it to `SQLITE_IOERR`). Preserves an
 * already-captured quota error within the same statement so rollback log lines
 * cannot overwrite it before the caller reads it.
 */
export function recordSqliteVfsErrorFromArgs(args: readonly unknown[]): void {
  const candidate = selectVfsErrorFromArgs(args);
  if (candidate === undefined) {
    return;
  }
  if (
    isQuotaExceededLike(lastSqliteVfsError) &&
    !isQuotaExceededLike(candidate)
  ) {
    return;
  }
  lastSqliteVfsError = candidate;
}

/** Clears any recorded VFS error before or after a SQLite statement call. */
export function clearLastSqliteVfsError(): void {
  lastSqliteVfsError = undefined;
}

/** Returns and clears the most recent VFS error logged during a statement. */
export function takeLastSqliteVfsError(): unknown {
  const error = lastSqliteVfsError;
  lastSqliteVfsError = undefined;
  return error;
}

/** The configuration SQLite reads when it loads, with its errors recorded. */
function configRecordingVfsErrors(existing: unknown): object {
  const config =
    typeof existing === "object" && existing !== null ? existing : {};
  const existingError = Reflect.get(config, "error");
  return Object.assign(Object.create(null), config, {
    error: (...args: unknown[]) => {
      recordSqliteVfsErrorFromArgs(args);
      if (typeof existingError === "function") {
        Reflect.apply(existingError, config, args);
        return;
      }
      console.error(...args);
    },
  });
}

/** Loads SQLite so that the errors its VFSes only log can be read back. */
export async function loadSqlite3RecordingVfsErrors(): Promise<Sqlite3Static> {
  const previousConfig: unknown = Reflect.get(globalThis, "sqlite3ApiConfig");
  const config = configRecordingVfsErrors(previousConfig);
  Reflect.set(globalThis, "sqlite3ApiConfig", config);

  try {
    const { default: sqlite3InitModule } = await import(
      "@tearleads/sqlite-instance/jswasm/sqlite3.mjs"
    );
    return await sqlite3InitModule();
  } finally {
    // The SQLite bootstrap deletes sqlite3ApiConfig after consuming it. Restore
    // only if initialization failed before that handoff.
    if (Reflect.get(globalThis, "sqlite3ApiConfig") === config) {
      if (previousConfig === undefined) {
        Reflect.deleteProperty(globalThis, "sqlite3ApiConfig");
      } else {
        Reflect.set(globalThis, "sqlite3ApiConfig", previousConfig);
      }
    }
  }
}
