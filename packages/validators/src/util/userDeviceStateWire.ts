import { sealedKeyringBytes } from "./containerKekKeyringWire";

/**
 * Shared wire arithmetic for a user's signed device state (#3503).
 *
 * `@tearleads/crypto` consumes these constants for the canonical codec, the
 * key-epoch envelopes, and the sealed user keyring, so each bound and each
 * exact-length equation has one definition for request guards to share.
 */

/** The signed state's format and algorithms; a new format is a new suite. */
export const USER_DEVICE_STATE_SUITE =
  "tearleads.user-device-state.ml-dsa87-ml-kem1024.v1";
export const USER_KEYRING_SEAL_SUITE = "tearleads.user-keyring.aes-256-gcm.v1";

/**
 * States one chain may hold, and devices it may ever have held. A verifier
 * reads a chain's whole history of hashes and device fingerprints to extend
 * it, so both are bounded; neither is reachable by legitimate use.
 */
export const MAX_USER_DEVICE_STATE_VERSION = 8192;
export const MAX_USER_LIFETIME_DEVICES = 1024;

/** Devices one user may have active at once. */
export const MAX_USER_DEVICES = 32;

/**
 * Write-time sanity cap on a user's lifetime key rotations. Every revocation
 * rotates once, so this is unreachable by legitimate use; it gives the keyring
 * length equation a hard ceiling.
 */
export const MAX_USER_KEY_EPOCH = 4096;

/**
 * Lower caps enforced on device-signed transitions, reserving headroom
 * exclusively for root-signed recovery states (#3619). A compromised active
 * device can burn only up to these limits and can never lock out the recovery
 * phrase from revoking it and enrolling a replacement.
 */
export const MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION = 7168;
export const MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES = 896;
export const MAX_DEVICE_SIGNED_USER_KEY_EPOCH = 3584;

/** The per-epoch secret every active device and the recovery key unwrap. */
export const USER_KEY_EPOCH_SECRET_BYTES = 32;

export const SEALED_USER_KEYRING_HEADER_BYTES = 8;
export const SEALED_USER_KEYRING_ENTRY_BYTES = 64;
export const SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES = 16;

/** The exact sealed length of a keyring holding `keyEpoch - 1` predecessors. */
export function sealedUserKeyringBytes(keyEpoch: number): number {
  return sealedKeyringBytes(keyEpoch, {
    aeadOverheadBytes: SEALED_USER_KEYRING_AEAD_OVERHEAD_BYTES,
    entryBytes: SEALED_USER_KEYRING_ENTRY_BYTES,
    headerBytes: SEALED_USER_KEYRING_HEADER_BYTES,
  });
}

/** A device label's UTF-8 bytes before sealing. */
export const MAX_USER_DEVICE_LABEL_BYTES = 128;
/** What sealing adds to a device label or descriptor: nonce and AEAD tag. */
export const SEALED_USER_DEVICE_FIELD_OVERHEAD_BYTES = 12 + 16;

/**
 * A device descriptor (platform and operating system) is canonical JSON of at
 * most this many UTF-8 bytes before sealing, with the same AES-GCM overhead as
 * a label. Its operating system name is at most 64 UTF-8 bytes.
 */
export const MAX_USER_DEVICE_DESCRIPTOR_BYTES = 128;
export const MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES = 64;

/** Links one chain page may serve; a reader pages from its last version. */
export const USER_DEVICE_CHAIN_PAGE_LIMIT = 64;
