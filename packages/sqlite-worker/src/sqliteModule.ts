import type { Sqlite3Static } from "@tearleads/sqlite-instance";
import { recordSqliteVfsErrorFromArgs } from "./sqliteVfsError";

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
