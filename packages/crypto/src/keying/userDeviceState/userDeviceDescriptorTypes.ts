/** How an install runs Tearleads. */
export const USER_DEVICE_PLATFORMS = [
  "android",
  "cli",
  "desktop",
  "ios",
  "web",
] as const;

export type UserDevicePlatform = (typeof USER_DEVICE_PLATFORMS)[number];

/**
 * What a device is: the platform it runs Tearleads on and, when known, its
 * operating system. It is a claim by whichever active device last wrote it,
 * never attested, and is sealed under the key epoch like a label, so only the
 * user's own active devices read it.
 */
export interface UserDeviceDescriptor {
  readonly platform: UserDevicePlatform;
  readonly os: string | null;
}

/**
 * Why a descriptor cannot be sealed: an unknown platform, an operating system
 * name that is not plain trimmed text, or one too long for its own bound or,
 * once JSON escapes are counted, for the sealed plaintext's.
 */
export type UserDeviceDescriptorRefusal =
  "unsupported_platform" | "os_not_plain_text" | "too_long";
