import {
  normalizeUserDeviceDescriptor,
  type UserDeviceDescriptor,
  type UserDeviceDescriptorRefusal,
  userDeviceDescriptorRefusal,
} from "@tearleads/crypto";
import { MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES } from "@tearleads/validators/util";

const REFUSAL_REASONS = {
  os_not_plain_text:
    "Device operating system must be plain text, without control or invisible formatting characters.",
  too_long: `Device operating system must be at most ${MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES} UTF-8 bytes.`,
  unsupported_platform: "Device platform must be one Tearleads supports.",
} as const satisfies Record<UserDeviceDescriptorRefusal, string>;

/**
 * A descriptor a host detected or a user confirmed, with its operating system
 * trimmed and an empty one read as unknown; null when there is none. One that
 * still cannot be sealed throws a RangeError saying why, before anything is
 * signed or sent.
 */
export function prepareDeviceDescriptor(
  descriptor: UserDeviceDescriptor | null | undefined,
): UserDeviceDescriptor | null {
  if (descriptor === null || descriptor === undefined) return null;
  const trimmed = {
    os: descriptor.os?.trim() || null,
    platform: descriptor.platform,
  };
  const refusal = userDeviceDescriptorRefusal(trimmed);
  if (refusal !== null) throw new RangeError(REFUSAL_REASONS[refusal]);
  return normalizeUserDeviceDescriptor(trimmed);
}
