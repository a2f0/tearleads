export interface SigningKeyPair {
  readonly signingPublicKey: Uint8Array;
  readonly signingPrivateKey: Uint8Array;
}

export const ML_DSA87_PUBLIC_KEY_BYTES = 2592;
export const ML_DSA87_SECRET_KEY_BYTES = 4896;
export const ML_DSA87_SIGNATURE_BYTES = 4627;
