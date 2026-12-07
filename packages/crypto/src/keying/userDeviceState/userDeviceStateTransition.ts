import { userDeviceStateClient } from "../core/userDeviceStateClient";
import type {
  UnsignedUserDeviceState,
  UserDeviceChainDevice,
  UserDeviceChainProgress,
} from "./userDeviceStateTypes";
import {
  trustedUserDeviceChain,
  trustedUserDeviceState,
} from "./userDeviceWire";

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
const MISMATCHES = [
  "device_added_at_mismatch",
  "device_cap_requires_root",
  "device_identity_changed",
  "device_key_reuse",
  "device_lifetime_limit",
  "epoch_advance_without_key_change",
  "genesis_not_root_signed",
  "key_change_without_epoch",
  "key_epoch_decrease",
  "key_epoch_jump",
  "key_reuse",
  "previous_hash_mismatch",
  "removal_without_key_rotation",
  "root_identity_changed",
  "signer_not_active",
  "user_mismatch",
  "version_not_contiguous",
] as const;

export type UserDeviceStateTransitionMismatch = (typeof MISMATCHES)[number];

export function activeUserDevices(
  progress: UserDeviceChainProgress,
): UserDeviceChainDevice[] {
  return progress.devices.filter((device) => device.removedVersion === null);
}

/**
 * Pure: decides from a verified chain and a normalized candidate alone. It
 * checks no signature and no key material; `advanceUserDeviceChain` does.
 * `@tearleads/core` holds the rules (`keying/device/transition.rs`).
 */
export function getUserDeviceStateTransitionMismatch(input: {
  readonly previous: UserDeviceChainProgress | null;
  readonly next: UnsignedUserDeviceState;
}): UserDeviceStateTransitionMismatch | null {
  const { mismatch } = userDeviceStateClient.userDeviceStateTransition({
    previous: input.previous
      ? trustedUserDeviceChain(input.previous, false)
      : undefined,
    next: trustedUserDeviceState(input.next),
  });
  if (mismatch === "") return null;
  const named = MISMATCHES.find((candidate) => candidate === mismatch);
  if (!named) {
    throw new Error("@tearleads/core named a transition mismatch of no kind");
  }
  return named;
}
