import { CoreDatabaseFailureKind } from "@tearleads/core";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import { getRustPersistenceClient } from "../../shared/rustClient";
import type { ExecSql } from "../sqlExec";

// "The database was not there", as distinct from "the work was wrong".
//
// The runtime is released and rebooted underneath in-flight callers on every
// identity switch, logout, and Explorer retry, so any long, network-bound
// operation can lose its database at an await. Callers that treat a vanishing
// database as a benign outcome — sync lanes, hydration, device-first projection
// — discriminate on this module rather than on message text or a domain code.

/** Raised when database-backed work is asked for while the database is not ready. */
export class DatabaseUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseUnavailableError";
  }
}

const DESTROYED_DATABASE_CLIENT_MESSAGES = [
  "Database client is unavailable.",
  "Database worker client has been destroyed.",
  "Database worker failed.",
  "DB has been closed.",
] as const;

const BUSY_CAUSE_DEPTH_LIMIT = 8;

function collectErrorCauseChain(error: unknown): {
  readonly hasUnavailableInstance: boolean;
  readonly messages: string[];
} {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let hasUnavailableInstance = false;
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (current instanceof DatabaseUnavailableError) {
      hasUnavailableInstance = true;
    }
    messages.push(current.message);
    current = current.cause;
  }
  return { hasUnavailableInstance, messages };
}

/**
 * True when an error means the database went away underneath in-flight work,
 * not that the caller was wrong. Classified via `tearleads-client`, with a
 * deterministic string-match fallback if the WASM module is unavailable during
 * teardown or boot.
 */
export function isDatabaseUnavailableError(error: unknown): boolean {
  const { hasUnavailableInstance, messages } = collectErrorCauseChain(error);
  if (messages.length === 0) return false;
  if (hasUnavailableInstance) return true;
  try {
    const response = getRustPersistenceClient().classifyDatabaseErrorChain({
      busyMessage: "",
      hasUnavailableErrorInstance: false,
      messages,
    });
    return response.kind === CoreDatabaseFailureKind.UNAVAILABLE;
  } catch {
    return messages.some((msg) =>
      DESTROYED_DATABASE_CLIENT_MESSAGES.some((needle) => msg.includes(needle)),
    );
  }
}

/**
 * True when the SQLite worker refused a statement because another connection
 * held a transaction past the lease wait bound. Classified via
 * `tearleads-client`, with a bounded-depth fallback if WASM is unavailable
 * during teardown or boot.
 */
export function isDatabaseTransactionBusyError(error: unknown): boolean {
  const { messages } = collectErrorCauseChain(error);
  if (messages.length === 0) return false;
  try {
    const response = getRustPersistenceClient().classifyDatabaseErrorChain({
      busyMessage: DATABASE_TRANSACTION_BUSY_MESSAGE,
      hasUnavailableErrorInstance: false,
      messages,
    });
    return response.kind === CoreDatabaseFailureKind.BUSY;
  } catch {
    return messages
      .slice(0, BUSY_CAUSE_DEPTH_LIMIT)
      .some((msg) => msg.includes(DATABASE_TRANSACTION_BUSY_MESSAGE));
  }
}

/**
 * True while `database` is still `ready` and backed by the same `execSql`
 * instance a caller captured when starting work.
 */
export function isSameReadyDatabase(
  database: {
    readonly execSql: ExecSql | null;
    readonly status: string;
  },
  execSql: ExecSql | null | undefined,
): boolean {
  return (
    Boolean(execSql) &&
    database.status === "ready" &&
    database.execSql === execSql
  );
}
