import type { KeyingRefusal, SignatureObligation } from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import { sameBytes } from "../../primitives/sameBytes";
import { verify } from "../../signing/verify";
import type { SignatureVerificationInput } from "../../signing/verifyBatch";
import type { KeyingArtifactBound } from "./artifactJson";
import { MAX_INLINE_JSON_LENGTH } from "./canonicalPieces";
import { keyingRefusalToError, throwCoreRefusal } from "./coreRefusal";
import { throwVerification } from "./shared";

/*
 * How an answer of a keying service in `@tearleads/core` becomes what this
 * package's verifiers return and throw.
 *
 * The core checks an artifact's structure, hashes, order, and authorization.
 * It never checks a signature: it names each signature its answer depends on
 * as an obligation, in the order the TypeScript verifier checked them, and
 * this package checks them through the signing functions it has always used.
 * So the signature caches, the batching, and the seam tests stand a fast
 * stand-in on all stay where they were, and nothing in the core can be asked
 * to skip a signature.
 */

const SHA256_DIGEST_BYTES = 32;

/** The `outcome` of a keying response whose result is a digest. */
type DigestOutcome =
  | { readonly case: "digest"; readonly value: Uint8Array }
  | { readonly case: "refusal"; readonly value: KeyingRefusal }
  | { readonly case: undefined; readonly value?: undefined };

/** The digest a keying service answered with, in lowercase hex. */
export function digestHex(outcome: DigestOutcome): string {
  if (outcome.case !== "digest") {
    return throwCoreRefusal(outcome.value);
  }
  if (outcome.value.byteLength !== SHA256_DIGEST_BYTES) {
    throw new Error("@tearleads/core answered with a digest of the wrong size");
  }
  return bytesToHex(outcome.value);
}

/**
 * The bound of an artifact that is one record of scalar fields: ids, hashes,
 * numbers, and keys. No field of such a record is a collection, so none has a
 * `@tearleads/validators` limit to derive a bound from; the bound is the most
 * JSON text this package handed the core in one request before verifiers
 * moved there. `label` names the artifact in the refusal of a larger one.
 */
export function recordArtifactBound(label: string): KeyingArtifactBound {
  return {
    maxLength: MAX_INLINE_JSON_LENGTH,
    refuseOversize: () =>
      throwVerification(
        "invalid_shape",
        `${label} is larger than a keying request carries`,
      ),
  };
}

/**
 * The `outcome` of a keying response whose verifier checks signatures: its
 * value, or the refusal it reached after the last signature it checked. Name
 * the cases `value` and `refusal` in the response's `oneof`.
 */
export type KeyingOutcome<T> =
  | { readonly case: "value"; readonly value: T }
  | { readonly case: "refusal"; readonly value: KeyingRefusal }
  | { readonly case: undefined; readonly value?: undefined };

/** The value of a keying answer, or the refusal it holds, thrown. */
export function outcomeValue<TOutcome extends KeyingOutcome<unknown>>(
  outcome: TOutcome,
): Extract<TOutcome, { readonly case: "value" }>["value"];
export function outcomeValue(outcome: KeyingOutcome<unknown>): unknown {
  if (outcome.case !== "value") {
    return throwCoreRefusal(outcome.value);
  }
  return outcome.value;
}

/**
 * Checks signatures in order and answers how many of the leading ones
 * verify: the index of the first that does not, or their count. It decides
 * each as `verify` does; it may only do their mathematics together, or
 * remember one it has checked, as `verifyHistorySignature.acceptedPrefixLength`
 * does.
 */
export type SignatureDischarge = (
  signatures: readonly SignatureVerificationInput[],
) => number | Promise<number>;

/** Checks each signature with `verify`, stopping at the first refused. */
function verifiedSignaturePrefix(
  signatures: readonly SignatureVerificationInput[],
): number {
  const refused = signatures.findIndex(
    ({ signature, message, publicKey }) =>
      !verify(signature, message, publicKey),
  );
  return refused < 0 ? signatures.length : refused;
}

/**
 * The value of a keying answer, once every signature it depends on holds.
 *
 * The obligations are discharged in order. The first signature that does not
 * verify decides the answer: its obligation's refusal is thrown, whatever the
 * outcome says, because the TypeScript verifier stopped there. Only when all
 * hold is the outcome read: its refusal is thrown, or its value returned.
 *
 * A caller builds a `Verified*` value from nothing but what this returns. It
 * returns nothing unless `discharge` vouched for every obligation: a count
 * that is not one of the obligations, an obligation with no refusal the core
 * could have meant, and an outcome that is neither value nor refusal are
 * faults, thrown as plain errors and never read as acceptance.
 */
export async function settleKeyingOutcome<T>(
  obligations: readonly SignatureObligation[],
  outcome: KeyingOutcome<T>,
  discharge: SignatureDischarge = verifiedSignaturePrefix,
): Promise<T> {
  const accepted =
    obligations.length === 0
      ? 0
      : await discharge(
          obligations.map(({ signature, message, publicKey }) => ({
            signature,
            message,
            publicKey,
          })),
        );
  if (
    !Number.isInteger(accepted) ||
    accepted < 0 ||
    accepted > obligations.length
  ) {
    throw new Error(
      "a signature check answered with a count that is not of its signatures",
    );
  }
  if (accepted < obligations.length) {
    throw keyingRefusalToError(obligations[accepted]?.failure);
  }
  if (outcome.case !== "value") {
    throw keyingRefusalToError(
      outcome.case === "refusal" ? outcome.value : undefined,
    );
  }
  return outcome.value;
}

/**
 * An artifact with one signer is accepted only on a signature under that
 * signer's key. The core names that signature as its one obligation; an
 * acceptance that named none, or one under another key, is a fault in the
 * core and never an acceptance. `accepted` says what it would have accepted.
 */
export function assertSignatureChecked(
  obligations: readonly { readonly publicKey: Uint8Array }[],
  signerPublicKey: Uint8Array,
  accepted: string,
): void {
  const [obligation, ...others] = obligations;
  if (
    !obligation ||
    others.length > 0 ||
    !sameBytes(obligation.publicKey, signerPublicKey)
  ) {
    throw new Error(`@tearleads/core accepted ${accepted}`);
  }
}
