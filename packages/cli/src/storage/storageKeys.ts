import { hkdfSha256 } from "@tearleads/crypto";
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

const SALT = "tearleads.cli.local-storage.hkdf-salt.v1";
const KEY_BYTES = 32;

/**
 * A 32-byte key for one use of an identity's local store on one target,
 * derived from its signing private key with HKDF-SHA-256 via `@tearleads/crypto`.
 * The store has no key of its own to lose: whoever holds the recovery key can
 * read it, and nobody else.
 *
 * Changing the salt, a label, or the input orphans every existing store.
 */
export function deriveStorageKey(input: {
  readonly purpose: StorageKeyPurpose;
  readonly signingPrivateKey: Uint8Array;
  readonly target: TargetName;
}): Uint8Array {
  return hkdfSha256(
    input.signingPrivateKey,
    SALT,
    `tearleads.cli.local-storage.${input.purpose}-key.v1:${input.target}`,
    KEY_BYTES,
  );
}
