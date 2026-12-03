import {
  deriveUserEncryptionKeyPair,
  ML_KEM1024_PUBLIC_KEY_BYTES,
  ML_KEM1024_SECRET_KEY_BYTES,
  type RecipientEntry,
  toFingerprint,
  unwrapDek,
} from "@tearleads/crypto";

/** ML-KEM-1024 secret key layout: dk_pke (1536 bytes) || ek_pke (1568 bytes) || H(ek) || z */
const ML_KEM1024_PK_OFFSET = 1536;

/**
 * One ML-KEM-1024 secret key or an ordered list of epoch secret keys (newest
 * first) that a reader tries when opening user-targeted envelopes.
 */
export type UnwrapSecretKey = Uint8Array | readonly Uint8Array[];

/** Normalizes a single key or list into a non-mutated array. */
export function normalizeUnwrapSecretKeys(
  secretKey: UnwrapSecretKey,
): readonly Uint8Array[] {
  return secretKey instanceof Uint8Array ? [secretKey] : secretKey;
}

/**
 * Derives ML-KEM-1024 secret keys for every held user key epoch, newest first,
 * so current-epoch envelopes open on the first check while historical wraps
 * still open with their predecessor epoch key.
 */
export function deriveUserEncryptionSecretKeys(
  keyEpochSecrets: readonly Uint8Array[],
): Uint8Array[] {
  const keys: Uint8Array[] = [];
  for (let index = keyEpochSecrets.length - 1; index >= 0; index -= 1) {
    const secret = keyEpochSecrets[index];
    if (!secret) continue;
    keys.push(deriveUserEncryptionKeyPair(secret).secretKey);
  }
  return keys;
}

async function secretKeyFingerprint(secretKey: Uint8Array): Promise<string> {
  if (secretKey.length !== ML_KEM1024_SECRET_KEY_BYTES) {
    throw new Error("ML-KEM-1024 secret key has invalid length");
  }
  const publicKey = secretKey.slice(
    ML_KEM1024_PK_OFFSET,
    ML_KEM1024_PK_OFFSET + ML_KEM1024_PUBLIC_KEY_BYTES,
  );
  return toFingerprint(publicKey);
}

/**
 * Unwraps a recipient entry matching any key in `secretKey`. Matches by key
 * fingerprint first so corrupt ciphertext errors from the matching entry are
 * surfaced directly instead of hidden behind a fallback.
 */
export async function unwrapDekWithSecretKeys(
  recipients: RecipientEntry[],
  secretKey: UnwrapSecretKey,
): Promise<Uint8Array> {
  const keys = normalizeUnwrapSecretKeys(secretKey);
  if (keys.length === 1 && keys[0]) {
    return unwrapDek(recipients, keys[0]);
  }
  const fingerprints = new Set(
    recipients.map((recipient) => recipient.keyFingerprint),
  );
  for (const candidate of keys) {
    const fingerprint = await secretKeyFingerprint(candidate);
    if (fingerprints.has(fingerprint)) {
      return unwrapDek(recipients, candidate);
    }
  }
  throw new Error("No matching recipient entry found for this secret key");
}
