import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_KEY_EPOCH,
  MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
} from "@tearleads/validators/util";
import type { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
import { type DeviceEnrollmentInput, Unavailable } from "./deviceEnrollment";

export type EnrolledDeviceRecord = Extract<
  Awaited<ReturnType<typeof loadUserDeviceEnrollment>>,
  { readonly status: "enrolled" }
>;

export interface PlannedDeviceChainMutation {
  readonly addedDeviceCount: number;
  readonly lifetimeDeviceCount: number;
  readonly nextKeyEpoch: number;
  readonly nextVersion: number;
}

/**
 * Whether a planned device-chain transition enters the root-reserved headroom
 * below the hard lifetime ceilings (#3619).
 */
export function requiresRootForDeviceChainMutation(
  planned: PlannedDeviceChainMutation,
): boolean {
  return (
    planned.nextVersion > MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION ||
    planned.nextKeyEpoch > MAX_DEVICE_SIGNED_USER_KEY_EPOCH ||
    (planned.addedDeviceCount > 0 &&
      planned.lifetimeDeviceCount + planned.addedDeviceCount >
        MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES)
  );
}

export function resolveRecoveryTarget(
  input: DeviceEnrollmentInput,
  activeOwnDevice: EnrolledDeviceRecord | null,
): { readonly deviceId: string | null; readonly secretKey: Uint8Array } {
  if (activeOwnDevice) {
    return {
      deviceId: activeOwnDevice.deviceId,
      secretKey: activeOwnDevice.encapsulationKeyPair.secretKey,
    };
  }
  if (input.rootRecoveryKeyPair) {
    return {
      deviceId: null,
      secretKey: input.rootRecoveryKeyPair.secretKey,
    };
  }
  throw new Unavailable(
    "active device keys are required to unwrap user key epochs",
  );
}

export function resolveChainMutationSigner(
  input: DeviceEnrollmentInput,
  activeOwnDevice: EnrolledDeviceRecord | null,
  planned?: PlannedDeviceChainMutation,
):
  | {
      readonly kind: "device";
      readonly deviceId: string;
      readonly signingPrivateKey: Uint8Array;
    }
  | {
      readonly kind: "root";
      readonly signingPrivateKey: Uint8Array;
    } {
  const requiresRoot = planned
    ? requiresRootForDeviceChainMutation(planned)
    : false;
  if (activeOwnDevice && !requiresRoot) {
    return {
      kind: "device",
      deviceId: activeOwnDevice.deviceId,
      signingPrivateKey: activeOwnDevice.signingKeyPair.signingPrivateKey,
    };
  }
  if (input.rootSigningKeyPair) {
    return {
      kind: "root",
      signingPrivateKey: input.rootSigningKeyPair.signingPrivateKey,
    };
  }
  if (requiresRoot) {
    throw new Unavailable(
      "device chain limit reached for device-signed updates; use your recovery phrase to manage devices",
    );
  }
  throw new Unavailable("active device keys are required to update devices");
}
