import type { PqcServiceClient } from "@tearleads/core";
import type { KeyingVerificationResult } from "@tearleads/crypto";
import type { OperationSpec } from "../suite";
import { clearVerifiedSignatureCaches } from "./signatureCaches";

/** A hash no artifact has, for a verifier that must refuse one. */
export const WRONG_HASH = "0".repeat(64);

/** An honest artifact as it crosses into the core: its JSON, which needs no note. */
export function artifact(value: unknown) {
  return { json: JSON.stringify(value), notes: [] };
}

/** A signature the core names and leaves to its caller to verify. */
interface SignatureObligation {
  readonly signature: Uint8Array;
  readonly message: Uint8Array;
  readonly publicKey: Uint8Array;
}

/** Whether one named signature holds under the core's ML-DSA-87. */
export function obligationHolds(
  pqc: PqcServiceClient,
  { signature, message, publicKey }: SignatureObligation,
): boolean {
  return pqc.mlDsa87Verify({ signature, message, publicKey }).valid;
}

/** Whether every named signature holds, checked in one batch. */
export function obligationsHoldInBatch(
  pqc: PqcServiceClient,
  obligations: readonly SignatureObligation[],
): boolean {
  return pqc.mlDsa87VerifyBatch({
    items: obligations.map(({ signature, message, publicKey }) => ({
      signature,
      message,
      publicKey,
    })),
  }).allValid;
}

/** The value of an honest fixture's verification; throws if it was refused. */
export async function accepted<T>(
  verification: Promise<KeyingVerificationResult<T>>,
): Promise<T> {
  const result = await verification;
  if (!result.ok) throw result.error;
  return result.value;
}

/** Whether a verification was refused, as a forged fixture's must be. */
export async function refused(
  verification: Promise<{ readonly ok: boolean }>,
): Promise<boolean> {
  return !(await verification).ok;
}

interface VerifyOperation
  extends Pick<
    OperationSpec,
    "id" | "group" | "label" | "iterationsPerSample"
  > {
  /** What is verified, as the error of an arm that refuses it names it. */
  readonly subject: string;
  readonly verify: () => Promise<{ readonly ok: boolean }>;
  readonly acceptedByCore: () => boolean;
}

/**
 * Verifying one honest artifact on both arms. A refusal throws, so a broken
 * verifier never records a latency. The arms add no promise of their own to
 * what they time.
 */
export function verifyOperation({
  subject,
  verify,
  acceptedByCore,
  ...operation
}: VerifyOperation): OperationSpec {
  const refuse = (): never => {
    throw new Error(`${subject} refused`);
  };
  return {
    ...operation,
    activeBackend: "rust-wasm",
    runActive: async () => {
      if (!(await verify()).ok) refuse();
    },
    runRust: () => {
      if (!acceptedByCore()) refuse();
    },
  };
}

/** `verify` with no signature remembered, as on an artifact's first sight. */
export function firstSight<T>(verify: () => T): () => T {
  return () => {
    clearVerifiedSignatureCaches();
    return verify();
  };
}
