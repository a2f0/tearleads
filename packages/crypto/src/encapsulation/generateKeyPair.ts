import { pqcClient } from "../primitives/pqcClient";
import { randomBytes } from "../primitives/randomBytes";

export const ML_KEM1024_PUBLIC_KEY_BYTES = 1568;
export const ML_KEM1024_SECRET_KEY_BYTES = 3168;
export const ML_KEM1024_CIPHERTEXT_BYTES = 1568;
export const ML_KEM1024_SEED_BYTES = 64;

export interface EncapsulationKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

// ML-KEM-1024 provides Level 5 security of NIST's Post-Quantum Cryptography standardization (FIPS 203).
export function generateKemKeyPair(seed: Uint8Array): EncapsulationKeyPair {
  if (seed.length !== ML_KEM1024_SEED_BYTES) {
    throw new Error("ML-KEM-1024 seed must be 64 bytes");
  }

  const { publicKey, secretKey } = pqcClient.mlKem1024Keygen({ seed });
  return { publicKey, secretKey };
}

export function generateKemSeedAndKeyPair(): EncapsulationKeyPair {
  return generateKemKeyPair(randomBytes(ML_KEM1024_SEED_BYTES));
}

/**
 * FIPS 203 section 7.2 encapsulation-key check: the right length, and every
 * packed 12-bit coefficient before the final 32-byte public seed below
 * q = 3329. A key that fails it makes encapsulation throw.
 */
export function isMlKem1024PublicKey(bytes: Uint8Array): boolean {
  if (bytes.length !== ML_KEM1024_PUBLIC_KEY_BYTES) return false;
  return pqcClient.mlKem1024ValidatePublicKey({ publicKey: bytes }).valid;
}
