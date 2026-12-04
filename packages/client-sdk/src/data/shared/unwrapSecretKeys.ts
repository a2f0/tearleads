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

type SecretKeyRefresher = () => Promise<readonly Uint8Array[]>;

const secretKeyRefreshers = new WeakMap<
  readonly Uint8Array[],
  SecretKeyRefresher
>();

/**
 * Attaches an on-demand key-epoch refresh callback to a held key list so an
 * install that survives a device removal performed by another device can fetch
 * and unwrap newly minted epoch keys mid-session on the first unwrap miss.
 */
export function attachSecretKeyRefresh(
  keys: readonly Uint8Array[],
  refresh: SecretKeyRefresher,
): readonly Uint8Array[] {
  if (keys.length > 0) {
    secretKeyRefreshers.set(keys, refresh);
  }
  return keys;
}

/**
 * Invokes the attached self-chain key-epoch refresher once, returning the
 * refreshed key list or null when no refresher is attached.
 */
export async function refreshUnwrapSecretKeys(
  secretKey: UnwrapSecretKey,
): Promise<readonly Uint8Array[] | null> {
  if (secretKey instanceof Uint8Array) return null;
  const refresh = secretKeyRefreshers.get(secretKey);
  if (!refresh) return null;
  return refresh();
}

/** Normalizes a single key or list into a non-mutated array. */
function normalizeUnwrapSecretKeys(
  secretKey: UnwrapSecretKey,
): readonly Uint8Array[] {
  return secretKey instanceof Uint8Array ? [secretKey] : secretKey;
}

/**
 * Clones each secret key byte array so callers can zero their local copies in
 * `finally` without dropping an attached self-chain key-epoch refresher.
 */
export function cloneUnwrapSecretKeys(
  secretKey: UnwrapSecretKey,
): Uint8Array[] {
  const cloned = normalizeUnwrapSecretKeys(secretKey).map((key) => key.slice());
  if (!(secretKey instanceof Uint8Array)) {
    const refresh = secretKeyRefreshers.get(secretKey);
    if (refresh && cloned.length > 0) {
      secretKeyRefreshers.set(cloned, refresh);
    }
  }
  return cloned;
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

const secretKeyFingerprintCache = new WeakMap<Uint8Array, Promise<string>>();

function secretKeyFingerprint(secretKey: Uint8Array): Promise<string> {
  const cached = secretKeyFingerprintCache.get(secretKey);
  if (cached) return cached;
  if (secretKey.length !== ML_KEM1024_SECRET_KEY_BYTES) {
    return Promise.reject(
      new Error("ML-KEM-1024 secret key has invalid length"),
    );
  }
  const publicKey = secretKey.slice(
    ML_KEM1024_PK_OFFSET,
    ML_KEM1024_PK_OFFSET + ML_KEM1024_PUBLIC_KEY_BYTES,
  );
  const promise = toFingerprint(publicKey);
  secretKeyFingerprintCache.set(secretKey, promise);
  return promise;
}

async function findMatchingSecretKey(
  recipients: RecipientEntry[],
  keys: readonly Uint8Array[],
): Promise<Uint8Array | null> {
  const fingerprints = new Set(
    recipients.map((recipient) => recipient.keyFingerprint),
  );
  for (const candidate of keys) {
    const fingerprint = await secretKeyFingerprint(candidate);
    if (fingerprints.has(fingerprint)) return candidate;
  }
  return null;
}

/**
 * Unwraps a recipient entry matching any key in `secretKey`. Matches by key
 * fingerprint first so corrupt ciphertext errors from the matching entry are
 * surfaced directly instead of hidden behind a fallback. When no held key
 * matches and a refresh callback is attached, refreshes the install's own
 * device chain once before failing.
 */
export async function unwrapDekWithSecretKeys(
  recipients: RecipientEntry[],
  secretKey: UnwrapSecretKey,
  options?: { readonly allowRefresh?: boolean | undefined },
): Promise<Uint8Array> {
  const keys = normalizeUnwrapSecretKeys(secretKey);
  const refresh =
    options?.allowRefresh === false || secretKey instanceof Uint8Array
      ? undefined
      : secretKeyRefreshers.get(secretKey);
  if (keys.length === 1 && keys[0] && !refresh) {
    return unwrapDek(recipients, keys[0]);
  }
  const match = await findMatchingSecretKey(recipients, keys);
  if (match) return unwrapDek(recipients, match);
  if (refresh) {
    const refreshed = await refresh();
    const refreshedMatch = await findMatchingSecretKey(recipients, refreshed);
    if (refreshedMatch) return unwrapDek(recipients, refreshedMatch);
  }
  throw new Error("No matching recipient entry found for this secret key");
}
