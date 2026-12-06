import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { pqcClient } from "../primitives/pqcClient";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
} from "./generateKeyPair";

/**
 * Decodes a base64 ML-DSA-87 signature only if it is canonical (no whitespace,
 * exact padding, zeroed trailing pad bits) and matches the fixed signature size.
 */
export function decodeCanonicalSignature(signature: string): Uint8Array | null {
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(signature);
  } catch {
    return null;
  }
  if (
    bytes.length !== ML_DSA87_SIGNATURE_BYTES ||
    bytesToBase64(bytes) !== signature
  ) {
    return null;
  }
  return bytes;
}

// Verifies an ML-DSA-87 signature against the original message bytes.
export function verify(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array,
): boolean {
  if (
    signature.length !== ML_DSA87_SIGNATURE_BYTES ||
    publicKey.length !== ML_DSA87_PUBLIC_KEY_BYTES
  ) {
    return false;
  }

  try {
    return pqcClient.mlDsa87Verify({ signature, message, publicKey }).valid;
  } catch {
    return false;
  }
}
