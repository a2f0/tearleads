import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
  MAX_USER_LIFETIME_DEVICES,
} from "@tearleads/validators/util";
import { throwVerification } from "../core/shared";
import type { KeyingVerificationCode } from "../core/verificationError";
import type {
  UnsignedUserDeviceState,
  UserDeviceChainDevice,
  UserDeviceChainProgress,
  UserDeviceEntry,
} from "./userDeviceStateTypes";

/**
 * Why a state may not follow a verified chain. The rules, in one place:
 *
 * - Genesis is version 1 and only the root identity signs it.
 * - A successor extends the head by one version and names its hash.
 * - The root identity may sign any successor, with or without devices left;
 *   otherwise the signer is a device the head holds active. A device a state
 *   adds cannot sign that state.
 * - A device's keys never change, and a removed device id or key never
 *   returns. A chain holds a bounded number of devices over its lifetime.
 * - Device-signed states stop below the lifetime version, device, and key-epoch
 *   caps so headroom remains exclusively for root-signed recovery (#3619).
 * - Removing a device opens a new key epoch under a key the chain has never
 *   used, so the removed device cannot unwrap what is wrapped afterwards. The
 *   key epoch otherwise stays, or advances by one under a new key.
 */
export type UserDeviceStateTransitionMismatch =
  | "device_added_at_mismatch"
  | "device_cap_requires_root"
  | "device_identity_changed"
  | "device_key_reuse"
  | "device_lifetime_limit"
  | "epoch_advance_without_key_change"
  | "genesis_not_root_signed"
  | "key_change_without_epoch"
  | "key_epoch_decrease"
  | "key_epoch_jump"
  | "key_reuse"
  | "previous_hash_mismatch"
  | "removal_without_key_rotation"
  | "root_identity_changed"
  | "signer_not_active"
  | "user_mismatch"
  | "version_not_contiguous";

const mismatchCodes: Record<
  UserDeviceStateTransitionMismatch,
  KeyingVerificationCode
> = {
  device_added_at_mismatch: "invalid_shape",
  device_cap_requires_root: "unauthorized",
  device_identity_changed: "hash_mismatch",
  device_key_reuse: "duplicate_entry",
  device_lifetime_limit: "invalid_shape",
  epoch_advance_without_key_change: "key_epoch_reuse",
  genesis_not_root_signed: "unauthorized",
  key_change_without_epoch: "key_epoch_reuse",
  key_epoch_decrease: "key_epoch_reuse",
  key_epoch_jump: "key_epoch_reuse",
  key_reuse: "key_epoch_reuse",
  previous_hash_mismatch: "stale_predecessor",
  removal_without_key_rotation: "key_epoch_reuse",
  root_identity_changed: "object_mismatch",
  signer_not_active: "unauthorized",
  user_mismatch: "object_mismatch",
  version_not_contiguous: "stale_predecessor",
};

export function activeUserDevices(
  progress: UserDeviceChainProgress,
): UserDeviceChainDevice[] {
  return progress.devices.filter((device) => device.removedVersion === null);
}

/** The devices `next` holds that `previous` does not hold active. */
export function addedUserDevices(
  previous: UserDeviceChainProgress | null,
  next: UnsignedUserDeviceState,
): UserDeviceEntry[] {
  const active = new Set(
    previous
      ? activeUserDevices(previous).map((device) => device.deviceId)
      : [],
  );
  return next.devices.filter((device) => !active.has(device.deviceId));
}

function deviceLifetimeLimitMismatch(
  everHeldCount: number,
  addedCount: number,
  signerKind: UnsignedUserDeviceState["signerKind"],
): UserDeviceStateTransitionMismatch | null {
  if (addedCount === 0) return null;
  if (everHeldCount + addedCount > MAX_USER_LIFETIME_DEVICES) {
    return "device_lifetime_limit";
  }
  if (
    signerKind === "device" &&
    everHeldCount + addedCount > MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES
  ) {
    return "device_cap_requires_root";
  }
  return null;
}

function deviceMismatch(
  previous: UserDeviceChainProgress | null,
  next: UnsignedUserDeviceState,
): UserDeviceStateTransitionMismatch | null {
  const everHeld = previous?.devices ?? [];
  const active = new Map(
    everHeld
      .filter((device) => device.removedVersion === null)
      .map((device) => [device.deviceId, device]),
  );
  const userKeys = new Set(
    previous?.keyEpochs.map((epoch) => epoch.userEncryptionKeyFingerprint),
  );
  const added = next.devices.filter((device) => !active.has(device.deviceId));
  const limitMismatch = deviceLifetimeLimitMismatch(
    everHeld.length,
    added.length,
    next.signerKind,
  );
  if (limitMismatch) return limitMismatch;
  for (const device of next.devices) {
    const held = active.get(device.deviceId);
    if (held) {
      if (
        held.signingKeyFingerprint !== device.signingKeyFingerprint ||
        held.encapsulationKeyFingerprint !==
          device.encapsulationKeyFingerprint ||
        held.addedAt !== device.addedAt
      ) {
        return "device_identity_changed";
      }
      continue;
    }
    if (
      userKeys.has(device.encapsulationKeyFingerprint) ||
      everHeld.some(
        (other) =>
          other.deviceId === device.deviceId ||
          other.signingKeyFingerprint === device.signingKeyFingerprint ||
          other.encapsulationKeyFingerprint ===
            device.encapsulationKeyFingerprint,
      )
    ) {
      return "device_key_reuse";
    }
    if (device.addedAt !== next.signedAt) return "device_added_at_mismatch";
  }
  return null;
}

function keyEpochMismatch(
  previous: UserDeviceChainProgress,
  next: UnsignedUserDeviceState,
): UserDeviceStateTransitionMismatch | null {
  const { head } = previous;
  if (next.keyEpoch < head.keyEpoch) return "key_epoch_decrease";
  if (next.keyEpoch > head.keyEpoch + 1) return "key_epoch_jump";
  const sameKey =
    next.userEncryptionKeyFingerprint === head.userEncryptionKeyFingerprint;
  if (next.keyEpoch === head.keyEpoch) {
    if (!sameKey) return "key_change_without_epoch";
    const kept = new Set(next.devices.map((device) => device.deviceId));
    return activeUserDevices(previous).every((device) =>
      kept.has(device.deviceId),
    )
      ? null
      : "removal_without_key_rotation";
  }
  if (sameKey) return "epoch_advance_without_key_change";
  const used = new Set([
    ...previous.keyEpochs.map((epoch) => epoch.userEncryptionKeyFingerprint),
    ...previous.devices.map((device) => device.encapsulationKeyFingerprint),
  ]);
  return used.has(next.userEncryptionKeyFingerprint) ? "key_reuse" : null;
}

function deviceSignerMismatch(
  previous: UserDeviceChainProgress,
  next: UnsignedUserDeviceState,
): UserDeviceStateTransitionMismatch | null {
  if (next.signerKind !== "device") return null;
  const activeSigner = activeUserDevices(previous).some(
    (device) =>
      device.deviceId === next.signerDeviceId &&
      device.signingKeyFingerprint === next.signerKeyFingerprint,
  );
  if (!activeSigner) return "signer_not_active";
  if (
    next.version > MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION ||
    next.keyEpoch > MAX_DEVICE_SIGNED_USER_KEY_EPOCH
  ) {
    return "device_cap_requires_root";
  }
  return null;
}

/**
 * Pure: decides from a verified chain and a normalized candidate alone. It
 * checks no signature and no key material; `advanceUserDeviceChain` does.
 */
export function getUserDeviceStateTransitionMismatch(input: {
  readonly previous: UserDeviceChainProgress | null;
  readonly next: UnsignedUserDeviceState;
}): UserDeviceStateTransitionMismatch | null {
  const { next, previous } = input;
  if (!previous) {
    if (next.version !== 1) return "version_not_contiguous";
    if (next.signerKind !== "root") return "genesis_not_root_signed";
    return deviceMismatch(null, next);
  }
  if (next.userId !== previous.userId) return "user_mismatch";
  if (
    next.rootSigningKeyFingerprint !== previous.rootSigningKeyFingerprint ||
    next.rootRecoveryKeyFingerprint !== previous.rootRecoveryKeyFingerprint
  ) {
    return "root_identity_changed";
  }
  if (next.version !== previous.head.version + 1) {
    return "version_not_contiguous";
  }
  if (next.prevStateHash !== previous.stateHashes.at(-1)) {
    return "previous_hash_mismatch";
  }
  return (
    deviceSignerMismatch(previous, next) ??
    deviceMismatch(previous, next) ??
    keyEpochMismatch(previous, next)
  );
}

export function throwUserDeviceStateTransitionError(
  mismatch: UserDeviceStateTransitionMismatch,
): never {
  throwVerification(
    mismatchCodes[mismatch],
    `user device state transition refused: ${mismatch}`,
  );
}
