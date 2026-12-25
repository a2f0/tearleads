export const ML_KEM1024_PUBLIC_KEY_BYTES = 1568;
export const ML_KEM1024_SECRET_KEY_BYTES = 3168;
export const ML_KEM1024_CIPHERTEXT_BYTES = 1568;
export const ML_KEM1024_SEED_BYTES = 64;

export interface EncapsulationKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}
