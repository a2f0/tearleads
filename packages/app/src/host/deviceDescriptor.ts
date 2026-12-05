import type {
  UserDeviceDescriptor,
  UserDevicePlatform,
} from "@tearleads/client-sdk";
import {
  KeyingVerificationError,
  normalizeUserDeviceDescriptor,
} from "@tearleads/crypto";
import {
  applyHighEntropyHints,
  formatIdentity,
  parseOsFromUserAgent,
  readHighEntropyHints,
  UNKNOWN_ENVIRONMENT_VALUE,
  type UserAgentIdentity,
} from "../utils/userAgentOs";
import type { AppBuildInfo } from "./AppBuildInfo";
import { capacitorNativePlatform } from "./isCapacitor";

/**
 * What this install is, for the descriptor it seals into its user's device
 * chain when it registers, recovers, or asks to be paired. It is a best guess
 * from the build target and the user agent; pairing shows it to the user on
 * the approving device to confirm or correct.
 */

/** Safari, and Chromium without hints, freeze macOS at this version. */
const FROZEN_MAC_OS_VERSION = "10.15.7";

export function describeDevicePlatform(
  target: AppBuildInfo["target"] | undefined,
  nativePlatform: "android" | "ios" | null,
): UserDevicePlatform {
  if (nativePlatform !== null) return nativePlatform;
  return target === "electrobun" ? "desktop" : "web";
}

export function describeDeviceOs(
  platform: UserDevicePlatform,
  os: UserAgentIdentity,
): string | null {
  // iPadOS asks for desktop sites, so its native shell reads as a Mac.
  if (platform === "ios" && os.name === "macOS") return "iPadOS";
  if (os.name === UNKNOWN_ENVIRONMENT_VALUE) return null;
  return formatIdentity(
    os.name === "macOS" && os.version === FROZEN_MAC_OS_VERSION
      ? { name: os.name, version: UNKNOWN_ENVIRONMENT_VALUE }
      : os,
  );
}

/**
 * The descriptor to report, keeping the operating system only when it can be
 * sealed: a browser or extension can put anything in its user agent, and an
 * odd one must not stop registration, recovery, or pairing.
 */
export function sealableDeviceDescriptor(
  platform: UserDevicePlatform,
  os: string | null,
): UserDeviceDescriptor {
  const trimmed = os?.trim() || null;
  try {
    return normalizeUserDeviceDescriptor({ os: trimmed, platform });
  } catch (error) {
    if (!(error instanceof KeyingVerificationError)) throw error;
    return { os: null, platform };
  }
}

export async function detectDeviceDescriptor(
  target: AppBuildInfo["target"] | undefined,
): Promise<UserDeviceDescriptor> {
  const platform = describeDevicePlatform(target, capacitorNativePlatform());
  if (typeof navigator === "undefined") return { os: null, platform };
  const os = applyHighEntropyHints(
    parseOsFromUserAgent(navigator.userAgent),
    await readHighEntropyHints(),
  );
  return sealableDeviceDescriptor(platform, describeDeviceOs(platform, os));
}
