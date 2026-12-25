import { pqcClient } from "../primitives/pqcClient";
import { randomBytes } from "../primitives/randomBytes";
import type { SigningKeyPair } from "./constants";

export {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SECRET_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
  type SigningKeyPair,
} from "./constants";

// ML-DSA-87 provides Level 5 security of NIST's Post-Quantum Cryptography standardization (FIPS 204).
export function generateSigningKeyPair(seed: Uint8Array): SigningKeyPair {
  if (seed.length !== 32) {
    throw new Error("ML-DSA-87 signing seed must be 32 bytes");
  }

  const { publicKey, secretKey } = pqcClient.mlDsa87Keygen({ seed });
  return { signingPublicKey: publicKey, signingPrivateKey: secretKey };
}

export function generateSigningSeedAndKeyPair(): SigningKeyPair {
  return generateSigningKeyPair(randomBytes(32));
}
