import type { KeyingRefusal } from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import type { KeyingArtifactBound } from "./artifactJson";
import { MAX_INLINE_JSON_LENGTH } from "./canonicalPieces";
import { throwCoreRefusal } from "./coreRefusal";
import { throwVerification } from "./shared";

/*
 * How an answer of a keying service in `@tearleads/core` becomes what this
 * package's verifiers return and throw.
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
