import type {
  UserDeviceDescriptor,
  UserDevicePlatform,
} from "@tearleads/client-sdk";
import {
  USER_DEVICE_PLATFORMS,
  type UserDeviceDescriptorRefusal,
  userDeviceDescriptorRefusal,
} from "@tearleads/crypto";
import { MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES } from "@tearleads/validators/util";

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

const DRAFT_PROBLEMS = {
  os_not_plain_text:
    "Remove control or invisible formatting characters from the operating system.",
  too_long: `The operating system is too long. It must fit in ${MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES} bytes, and characters such as accented letters take more than one.`,
  unsupported_platform: "Choose a platform from the list.",
} as const satisfies Record<UserDeviceDescriptorRefusal, string>;

/**
 * Why the draft cannot be sealed, in words for the person editing it, or null
 * when it can. The bound is in UTF-8 bytes, not the characters an input's
 * `maxLength` counts, so the form checks it here.
 */
export function deviceDescriptorDraftProblem(
  draft: DeviceDescriptorDraft,
): string | null {
  const descriptor = descriptorFromDraft(draft);
  if (descriptor === null) return null;
  const refusal = userDeviceDescriptorRefusal(descriptor);
  return refusal === null ? null : DRAFT_PROBLEMS[refusal];
}

export function formatDeviceDescriptor(
  descriptor: UserDeviceDescriptor,
): string {
  const platform = DEVICE_PLATFORM_LABELS[descriptor.platform];
  return descriptor.os === null ? platform : `${platform} · ${descriptor.os}`;
}
