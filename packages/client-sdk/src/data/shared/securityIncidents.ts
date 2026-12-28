import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "@tearleads/crypto";

export type SecurityIncidentObjectKind =
  "blob" | "container" | "document" | "principal" | "user" | "unknown";

export interface SecurityIncident {
  readonly id: string;
  readonly trustDomain: string | null;
  readonly code: KeyingVerificationCode | "unrecognized_verification_code";
  readonly operation: string;
  readonly objectKind: SecurityIncidentObjectKind;
  readonly objectId: string | null;
  readonly organizationId: string | null;
  readonly evidenceHashes: Readonly<Record<string, string>>;
  /** Timestamp of the first equivalent detection. */
  readonly detectedAt: string;
  /** Timestamp of the most recent equivalent detection. */
  readonly lastDetectedAt: string;
  readonly occurrenceCount: number;
}

export interface SecurityIncidentContext {
  readonly operation: string;
  readonly objectKind: SecurityIncidentObjectKind;
  readonly objectId: string | null;
  readonly organizationId?: string | null | undefined;
  /** Protocol hashes only. Never pass plaintext, ciphertext, or error text. */
  readonly evidenceHashes?: Readonly<Record<string, string>> | undefined;
}

export type SecurityIncidentReporter = (
  error: unknown,
  context: SecurityIncidentContext,
) => Promise<void>;

/**
 * Where a reported incident ended up: `recorded` rows are durable in the local
 * ledger, `buffered` ones wait in memory for a retried write, and `failed`
 * ones were dropped, so only `recorded` justifies telling a user it was kept.
 */
export type SecurityIncidentRecordingStatus =
  "buffered" | "failed" | "recorded";

/**
 * Preserve identity and projection verification failures across workflow
 * boundaries that intentionally soften ordinary transport or availability
 * errors. These failures are terminal: retrying or falling back could continue
 * with an untrusted identity.
 */
export function isKeyingVerificationError(
  error: unknown,
): error is Error & { readonly code?: unknown } {
  return (
    error instanceof KeyingVerificationError ||
    (error instanceof Error && error.name === "KeyingVerificationError")
  );
}
