import { encodeArtifactJson } from "../keying/core/artifactJson";
import {
  type SignatureDischarge,
  settleKeyingOutcome,
} from "../keying/core/coreKeying";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import {
  KeyingVerificationError,
  type KeyingVerificationResult,
} from "../keying/core/verificationError";
import { ML_DSA87_SIGNATURE_BYTES } from "../signing/generateKeyPair";
import { verifyHistorySignature } from "../signing/verifiedHistorySignature";
import {
  PRINCIPAL_STATE_BOUND,
  principalStateOfFrame,
  toUnsignedPrincipalState,
} from "./principalState";
import type {
  SignedPrincipalState,
  UnsignedPrincipalState,
} from "./principalStateTypes";

/** The length of an ML-DSA-87 signature in canonical base64. */
export const SIGNATURE_TEXT_LENGTH =
  Math.ceil(ML_DSA87_SIGNATURE_BYTES / 3) * 4;
const BASE64_TEXT = /^[A-Za-z0-9+/=]+$/;

/**
 * The signature as it crosses. Only text of a signature's length in the
 * base64 alphabet can be one; anything else crosses as the empty string,
 * which the core refuses as no signature. So what a state's signature holds
 * never makes its header too long to read.
 */
export function crossedSignature(signature: unknown): string {
  return typeof signature === "string" &&
    signature.length === SIGNATURE_TEXT_LENGTH &&
    BASE64_TEXT.test(signature)
    ? signature
    : "";
}

/**
 * Checks each signature through the cache of history signatures, as this
 * verifier always has: a state seen before costs no mathematics again.
 */
const rememberedSignaturePrefix: SignatureDischarge = (signatures) => {
  const refused = signatures.findIndex(
    ({ signature, message, publicKey }) =>
      !verifyHistorySignature(signature, message, publicKey),
  );
  return refused < 0 ? signatures.length : refused;
};

function invalidShape(
  error: unknown,
): KeyingVerificationResult<UnsignedPrincipalState> {
  return {
    ok: false,
    error: new KeyingVerificationError(
      "invalid_shape",
      error instanceof Error ? error.message : String(error),
    ),
  };
}

/**
 * Distinguishes a header that cannot be encoded (`invalid_shape`: a field is
 * missing, malformed, or a non-canonical timestamp) from one that encodes but
 * was not signed by `publicKey` (`signature_mismatch`, which also covers a
 * signature that is not valid base64). Servers report the two differently:
 * the first is a malformed request, the second an unauthorized signer.
 *
 * `@tearleads/core` reads the header and names the signature it depends on;
 * the signature is checked here.
 */
export async function verifySignedPrincipalStateResult(
  state: SignedPrincipalState,
  publicKey: Uint8Array,
): Promise<KeyingVerificationResult<UnsignedPrincipalState>> {
  let artifact: ReturnType<typeof encodeArtifactJson>;
  try {
    const signature = crossedSignature(state.signature);
    artifact = encodeArtifactJson(
      { ...toUnsignedPrincipalState(state), signature },
      {
        // A signed state is a state and its signature: it may be longer
        // than a state by the signature's property and no more.
        maxLength:
          PRINCIPAL_STATE_BOUND.maxLength +
          ',"signature":""'.length +
          signature.length,
        refuseOversize: PRINCIPAL_STATE_BOUND.refuseOversize,
      },
    );
  } catch (error) {
    // A value with no fields to read, or one too long to be a header.
    return invalidShape(error);
  }
  const response = principalKeyingClient.verifySignedPrincipalState({
    state: artifact,
    publicKey,
  });
  if (response.outcome.case === "value" && response.obligations.length !== 1) {
    throw new Error(
      "@tearleads/core accepted a principal state without its signature",
    );
  }
  try {
    const frame = await settleKeyingOutcome<Uint8Array>(
      response.obligations,
      response.outcome,
      rememberedSignaturePrefix,
    );
    return { ok: true, value: principalStateOfFrame(frame) };
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return { ok: false, error };
    }
    throw error;
  }
}

export async function verifySignedPrincipalState(
  state: SignedPrincipalState,
  publicKey: Uint8Array,
): Promise<boolean> {
  return (await verifySignedPrincipalStateResult(state, publicKey)).ok;
}
