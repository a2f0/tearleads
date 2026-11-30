import type { TargetName } from "../targets";

/**
 * What a store's keys are derived for. Each gets its own label, so one key
 * never serves two uses.
 */
type StorageKeyPurpose =
  | "blob-names"
  | "blobs"
  | "principal-history"
  | "sqlite";

const ENCODER = new TextEncoder();
const SALT = ENCODER.encode("tearleads.cli.local-storage.hkdf-salt.v1");
const KEY_BITS = 256;

/**
 * A 32-byte key for one use of an identity's local store on one target,
 * derived from its signing private key with HKDF-SHA-256. The store has no
 * key of its own to lose: whoever holds the recovery key can read it, and
 * nobody else.
 *
 * Changing the salt, a label, or the input orphans every existing store.
 */
export async function deriveStorageKey(input: {
  readonly purpose: StorageKeyPurpose;
  readonly signingPrivateKey: Uint8Array;
  readonly target: TargetName;
}): Promise<Uint8Array> {
  // `importKey` wants its own buffer; the copy is wiped once it is imported.
  const copy = new Uint8Array(input.signingPrivateKey);
  let material: CryptoKey;
  try {
    material = await crypto.subtle.importKey("raw", copy, "HKDF", false, [
      "deriveBits",
    ]);
  } finally {
    copy.fill(0);
  }
  const info = ENCODER.encode(
    `tearleads.cli.local-storage.${input.purpose}-key.v1:${input.target}`,
  );
  return new Uint8Array(
    await crypto.subtle.deriveBits(
      { hash: "SHA-256", info, name: "HKDF", salt: SALT },
      material,
      KEY_BITS,
    ),
  );
}
