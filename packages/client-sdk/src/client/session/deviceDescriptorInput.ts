import {
  KeyingVerificationError,
  normalizeUserDeviceDescriptor,
  type UserDeviceDescriptor,
} from "@tearleads/crypto";
import { MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES } from "@tearleads/validators/util";
import { Unavailable } from "./deviceChainRead";

/**
 * A descriptor a host detected or a user confirmed, with its operating system
 * trimmed and an empty one read as unknown; null when there is none. One that
 * cannot be sealed is refused before anything is signed.
 */
export function normalizeDeviceDescriptor(
  descriptor: UserDeviceDescriptor | null | undefined,
): UserDeviceDescriptor | null {
  if (descriptor === null || descriptor === undefined) return null;
  const os = descriptor.os?.trim() || null;
  try {
    return normalizeUserDeviceDescriptor({ os, platform: descriptor.platform });
  } catch (error) {
    if (!(error instanceof KeyingVerificationError)) throw error;
    throw new Unavailable(
      `Device platform must be known and its operating system at most ${MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES} UTF-8 bytes of plain text.`,
    );
  }
}
