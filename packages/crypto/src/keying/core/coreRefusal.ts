import {
  KeyingVerificationCode as CoreCode,
  KeyingErrorKind,
  type KeyingRefusal,
  PrincipalPolicyValidationCode,
} from "@tearleads/core";
import {
  PrincipalPolicyValidationError,
  type PrincipalPolicyValidationErrorCode,
} from "../../principalState/principalPolicyValidationError";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "./verificationError";

/**
 * The code each refusal code of `@tearleads/core` stands for. The core spells a
 * code in upper snake case and this package in lower; `UNSPECIFIED` is the
 * wire's zero value and names no refusal.
 */
const REFUSAL_CODES: Record<CoreCode, KeyingVerificationCode | null> = {
  [CoreCode.UNSPECIFIED]: null,
  [CoreCode.DUPLICATE_ENTRY]: "duplicate_entry",
  [CoreCode.EQUIVOCATION]: "equivocation",
  [CoreCode.HASH_MISMATCH]: "hash_mismatch",
  [CoreCode.INVALID_DOMAIN]: "invalid_domain",
  [CoreCode.INVALID_SHAPE]: "invalid_shape",
  [CoreCode.KEY_EPOCH_REUSE]: "key_epoch_reuse",
  [CoreCode.MISSING_DEPENDENCY]: "missing_dependency",
  [CoreCode.OBJECT_MISMATCH]: "object_mismatch",
  [CoreCode.ROLLBACK]: "rollback",
  [CoreCode.SIGNATURE_MISMATCH]: "signature_mismatch",
  [CoreCode.SIGNER_MISMATCH]: "signer_mismatch",
  [CoreCode.STALE_PREDECESSOR]: "stale_predecessor",
  [CoreCode.UNAUTHORIZED]: "unauthorized",
};

/** The same for the codes of `PrincipalPolicyValidationError`. */
const POLICY_CODES: Record<
  PrincipalPolicyValidationCode,
  PrincipalPolicyValidationErrorCode | null
> = {
  [PrincipalPolicyValidationCode.UNSPECIFIED]: null,
  [PrincipalPolicyValidationCode.INVALID_ARTIFACT]: "invalid_artifact",
  [PrincipalPolicyValidationCode.INVALID_SHAPE]: "invalid_shape",
  [PrincipalPolicyValidationCode.MISSING_STATE]: "missing_state",
  [PrincipalPolicyValidationCode.STATE_CONFLICT]: "state_conflict",
  [PrincipalPolicyValidationCode.UNAUTHORIZED_SIGNER]: "unauthorized_signer",
};

/**
 * The error a refusal says its verifier threw: the class its kind names, with
 * that class's code and the refusal's message. Null when the refusal names
 * no class, or no code its class has, which the core never sends.
 */
function refusedError(refusal: KeyingRefusal): Error | null {
  if (refusal.kind === KeyingErrorKind.VERIFICATION) {
    const code = REFUSAL_CODES[refusal.code];
    return code ? new KeyingVerificationError(code, refusal.message) : null;
  }
  if (refusal.kind === KeyingErrorKind.PRINCIPAL_POLICY_VALIDATION) {
    const code = POLICY_CODES[refusal.policyCode];
    return code
      ? new PrincipalPolicyValidationError(code, refusal.message)
      : null;
  }
  return refusal.kind === KeyingErrorKind.ERROR
    ? new Error(refusal.message)
    : null;
}

/**
 * The error a refusal from `@tearleads/core` stands for: the
 * `KeyingVerificationError`, `PrincipalPolicyValidationError`, or plain
 * `Error` the TypeScript verifier threw, with its code and message. A keying
 * response holds its result or one refusal; a response with neither, or a
 * refusal of no kind or code this package knows, is a fault in the core. Its
 * error is a plain `Error` that says so, so it is never taken for an answer.
 */
export function keyingRefusalToError(
  refusal: KeyingRefusal | undefined,
): Error {
  return (
    (refusal && refusedError(refusal)) ??
    new Error(
      `@tearleads/core answered with neither a result nor a keying refusal${
        refusal ? `: ${refusal.message}` : ""
      }`,
    )
  );
}

/** Throws `keyingRefusalToError(refusal)`. */
export function throwCoreRefusal(refusal: KeyingRefusal | undefined): never {
  throw keyingRefusalToError(refusal);
}
