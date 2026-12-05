import {
  USER_DEVICE_STATE_SUITE,
  USER_KEYRING_SEAL_SUITE,
} from "@tearleads/validators/util";

/**
 * A user's signed device state (#3503): the append-only, hash-chained record of
 * which per-device keys act for an immutable root identity, and of the user
 * encryption key that container and group wraps target.
 *
 * The root identity is the seed-derived pair a peer pins: `rootSigningKey`
 * signs genesis and may always sign a successor, and `rootRecoveryKey` is the
 * cold KEM target that keeps the vault recoverable when every device is lost.
 * Device keys are random, never leave their device, and are named in the
 * signed state by fingerprint; their public keys travel beside the state.
 */
export { USER_DEVICE_STATE_SUITE, USER_KEYRING_SEAL_SUITE };

export type UserDeviceStateSignerKind = "device" | "root";

export interface UserDeviceEntry {
  deviceId: string;
  signingKeyFingerprint: string;
  encapsulationKeyFingerprint: string;
  /** The `signedAt` of the state that added this device. */
  addedAt: string;
  /** A label sealed under the current key epoch, or null. */
  encryptedLabel: string | null;
  /** A platform and operating system sealed under the current key epoch, or null. */
  encryptedDescriptor: string | null;
}

export interface UnsignedUserDeviceState {
  suite: typeof USER_DEVICE_STATE_SUITE;
  userId: string;
  version: number;
  prevStateHash: string | null;
  keyEpoch: number;
  rootSigningKeyFingerprint: string;
  rootRecoveryKeyFingerprint: string;
  userEncryptionKeyFingerprint: string;
  /** Every active device, ordered by device id. */
  devices: UserDeviceEntry[];
  keyEnvelopesHash: string;
  /** Null exactly at key epoch 1, which has no predecessor to retain. */
  sealedUserKeyringHash: string | null;
  signedAt: string;
  signerKind: UserDeviceStateSignerKind;
  /** The signing device, or null when the root identity signed. */
  signerDeviceId: string | null;
  signerKeyFingerprint: string;
}

export interface SignedUserDeviceState extends UnsignedUserDeviceState {
  signature: string;
}

/** A device's public keys in canonical base64, named in a state by fingerprint. */
export interface UserDevicePublicKeys {
  deviceId: string;
  signingPublicKey: string;
  encapsulationPublicKey: string;
}

/**
 * One state with exactly the public keys it introduces: the keys of the
 * devices it adds, and the user encryption key when it opens a key epoch.
 * Keys a chain already holds are never repeated.
 */
export interface UserDeviceStateLink {
  state: SignedUserDeviceState;
  addedDeviceKeys: UserDevicePublicKeys[];
  userEncryptionPublicKey: string | null;
}

export type UserKeyEnvelopeRecipientKind = "device" | "recovery";

/** The key epoch's secret wrapped to one active device or to the recovery key. */
export interface UserKeyEnvelope {
  recipientKind: UserKeyEnvelopeRecipientKind;
  /** Null exactly for the recovery envelope. */
  deviceId: string | null;
  recipientKeyFingerprint: string;
  kemCipherText: string;
  wrappedKey: string;
}

/** Every predecessor key epoch's secret, sealed under the current epoch. */
export interface SealedUserKeyring {
  version: 1;
  sealingSuite: typeof USER_KEYRING_SEAL_SUITE;
  userId: string;
  keyEpoch: number;
  userEncryptionKeyFingerprint: string;
  iv: string;
  sealed: string;
}

export interface UserKeyringEntry {
  keyEpoch: number;
  userEncryptionKeyFingerprint: string;
  secret: Uint8Array;
}

/** A link with the private-to-the-user artifacts its state commits to. */
export interface UserDeviceStateBundle {
  link: UserDeviceStateLink;
  keyEnvelopes: UserKeyEnvelope[];
  sealedUserKeyring: SealedUserKeyring | null;
}

/** The pinned root identity every chain is verified against. */
export interface UserRootIdentity {
  readonly userId: string;
  readonly rootSigningPublicKey: Uint8Array;
  readonly rootRecoveryPublicKey: Uint8Array;
}

/** A device the chain has held, with the versions it was active for. */
export interface UserDeviceChainDevice extends UserDevicePublicKeys {
  signingKeyFingerprint: string;
  encapsulationKeyFingerprint: string;
  addedAt: string;
  addedVersion: number;
  /** The version that removed the device; it was active strictly before it. */
  removedVersion: number | null;
}

export interface UserDeviceChainKeyEpoch {
  keyEpoch: number;
  userEncryptionPublicKey: string;
  userEncryptionKeyFingerprint: string;
  openedVersion: number;
}

/**
 * A chain verified from genesis to `head`. It holds strings and numbers only,
 * so a caller may persist it; whoever restores one vouches for it, because a
 * restored value is not verified again.
 */
export interface UserDeviceChainProgress {
  readonly userId: string;
  readonly rootSigningKeyFingerprint: string;
  readonly rootRecoveryKeyFingerprint: string;
  readonly head: UnsignedUserDeviceState;
  /** Index `version - 1` holds that version's state hash. */
  readonly stateHashes: readonly string[];
  /** Every device the chain has held, by `addedVersion` then device id. */
  readonly devices: readonly UserDeviceChainDevice[];
  /** Index `keyEpoch - 1` holds that epoch. */
  readonly keyEpochs: readonly UserDeviceChainKeyEpoch[];
}

export interface UserDeviceStateCheckpoint {
  readonly userId: string;
  readonly version: number;
  readonly stateHash: string;
}

/**
 * Exact signed head of a user's device chain cited by a direct-user container
 * grant or wrap, mirroring `ReferencedPrincipalHead` for managed principals.
 */
export interface ReferencedUserDeviceHead {
  userId: string;
  userDeviceStateHash: string;
  userKeyEpoch: number;
  keyFingerprint: string;
}
