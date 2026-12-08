import { CoreDatabaseFailureKind } from "@tearleads/core";
import { DATABASE_TRANSACTION_BUSY_MESSAGE } from "@tearleads/sqlite-worker/types";
import { getRustPersistenceClient } from "../../shared/rustClient";
import type { ExecSql } from "../sqlExec";

/** Raised when database-backed work is asked for while the database is not ready. */
export class DatabaseUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseUnavailableError";
  }
}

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
 * classified via `tearleads-client`.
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
    return false;
  }
}

/**
 * True when the SQLite worker refused a statement because another connection
 * held a transaction past the lease wait bound, classified via `tearleads-client`.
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
    return false;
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
