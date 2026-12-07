import {
  KeyingVerificationCode as CoreCode,
  type KeyingRefusal,
} from "@tearleads/core";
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

/**
 * Throws the `KeyingVerificationError` a refusal from `@tearleads/core` stands
 * for. A keying response holds its result or one refusal; a response with
 * neither, or a refusal with no code this package knows, is a fault in the
 * core and throws a plain `Error`, so it is never taken for an answer.
 */
export function throwCoreRefusal(refusal: KeyingRefusal | undefined): never {
  const code = refusal ? REFUSAL_CODES[refusal.code] : null;
  if (!refusal || !code) {
    throw new Error(
      `@tearleads/core answered with neither a result nor a keying refusal${
        refusal ? `: ${refusal.message}` : ""
      }`,
    );
  }
  throw new KeyingVerificationError(code, refusal.message);
}
