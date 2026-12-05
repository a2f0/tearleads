import type {
  UserDeviceDescriptor,
  UserDevicePlatform,
} from "@tearleads/client-sdk";
import { USER_DEVICE_PLATFORMS } from "@tearleads/crypto";

/** How each platform reads to a person. */
export const DEVICE_PLATFORM_LABELS = {
  android: "Android app",
  cli: "Command line",
  desktop: "Desktop app",
  ios: "iPhone or iPad app",
  web: "Web browser",
} as const satisfies Record<UserDevicePlatform, string>;

/** A descriptor as the user edits it: no platform yet, or free text. */
export interface DeviceDescriptorDraft {
  readonly platform: UserDevicePlatform | null;
  readonly os: string;
}

export function parseDevicePlatform(value: string): UserDevicePlatform | null {
  return USER_DEVICE_PLATFORMS.find((platform) => platform === value) ?? null;
}

export function draftFromDescriptor(
  descriptor: UserDeviceDescriptor | null,
): DeviceDescriptorDraft {
  return { os: descriptor?.os ?? "", platform: descriptor?.platform ?? null };
}

/** The descriptor to seal, or null when the user names no platform. */
export function descriptorFromDraft(
  draft: DeviceDescriptorDraft,
): UserDeviceDescriptor | null {
  if (draft.platform === null) return null;
  return { os: draft.os.trim() || null, platform: draft.platform };
}

export function formatDeviceDescriptor(
  descriptor: UserDeviceDescriptor,
): string {
  const platform = DEVICE_PLATFORM_LABELS[descriptor.platform];
  return descriptor.os === null ? platform : `${platform} · ${descriptor.os}`;
}
