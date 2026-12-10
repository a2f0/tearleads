import { keyingVerificationErrorInCauseChain } from "../../data/shared/securityIncidents";
import {
  isDatabaseTransactionBusyError,
  isDatabaseUnavailableError,
} from "../../data/sqlite/availability/databaseUnavailable";
import { isLocalSchemaMigrationLockTimeoutError } from "../../data/sqlite/sqlSchema";
import { Unavailable } from "./deviceChainRead";

export type DeviceEnrollmentOutcome =
  | { readonly status: "enrolled"; readonly deviceId: string }
  | { readonly status: "removed"; readonly deviceId: string }
  | { readonly status: "superseded" }
  | { readonly status: "unavailable"; readonly reason: string };

export const SUPERSEDED = { status: "superseded" } as const;

function isTransientLocalDatabaseError(error: unknown): boolean {
  return (
    isDatabaseUnavailableError(error) ||
    isDatabaseTransactionBusyError(error) ||
    isLocalSchemaMigrationLockTimeoutError(error)
  );
}

const LOCAL_DATABASE_UNAVAILABLE_REASON =
  "local database is temporarily unavailable";

/**
 * The outcome an enrollment that threw ends as. A chain that failed
 * verification is rethrown for the caller to report; an unreachable server, a
 * transient local database fault, or a sign-in that ended is an outcome.
 */
export function classifyEnrollmentError(
  error: unknown,
  isCallerCurrent: () => boolean,
): DeviceEnrollmentOutcome {
  // A chain that failed verification is evidence, whenever it surfaces.
  if (keyingVerificationErrorInCauseChain(error)) throw error;
  if (!isCallerCurrent()) return SUPERSEDED;
  if (error instanceof Unavailable) {
    return { status: "unavailable", reason: error.message };
  }
  if (isTransientLocalDatabaseError(error)) {
    return { status: "unavailable", reason: LOCAL_DATABASE_UNAVAILABLE_REASON };
  }
  throw error;
}
