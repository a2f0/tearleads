import {
  MAX_USER_DEVICE_DESCRIPTOR_BYTES,
  MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES,
} from "@tearleads/validators/util";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { assertExactKeys, throwVerification } from "../core/shared";
import {
  decodeUtf8OrNull,
  openDeviceField,
  readSealedDeviceField,
  sealDeviceField,
  sealedDeviceFieldAad,
} from "./sealedDeviceField";
import { deriveUserDeviceDescriptorKey } from "./userKeyEpoch";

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
 * operating system. It is a claim by whoever added the device, never attested,
 * and is sealed under the key epoch like a label, so only the user's own
 * active devices read it.
 */
export interface UserDeviceDescriptor {
  readonly platform: UserDevicePlatform;
  readonly os: string | null;
}

const TEXT_ENCODER = new TextEncoder();
const DESCRIPTOR_LABEL = "user device descriptor";

function isUserDevicePlatform(value: unknown): value is UserDevicePlatform {
  return USER_DEVICE_PLATFORMS.some((platform) => platform === value);
}

function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isDescriptorOs(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value.isWellFormed() &&
    !hasControlCharacter(value) &&
    TEXT_ENCODER.encode(value).byteLength <= MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES
  );
}

function serializeDescriptor(descriptor: UserDeviceDescriptor): Uint8Array {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      version: 1,
      platform: descriptor.platform,
      os: descriptor.os,
    }),
  );
}

/**
 * Refuses an unknown platform, an operating system name out of bounds, or a
 * descriptor whose sealed plaintext would exceed its bound once JSON escapes
 * are counted, so every normalized descriptor seals.
 */
export function normalizeUserDeviceDescriptor(
  value: unknown,
): UserDeviceDescriptor {
  const record = assertExactKeys(value, ["os", "platform"], DESCRIPTOR_LABEL);
  if (!isUserDevicePlatform(record.platform)) {
    throwVerification(
      "invalid_shape",
      `${DESCRIPTOR_LABEL}.platform is unsupported`,
    );
  }
  if (record.os !== null && !isDescriptorOs(record.os)) {
    throwVerification(
      "invalid_shape",
      `${DESCRIPTOR_LABEL}.os must be null or 1 to ${MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES} UTF-8 bytes of trimmed text`,
    );
  }
  const descriptor = { platform: record.platform, os: record.os };
  if (
    serializeDescriptor(descriptor).byteLength >
    MAX_USER_DEVICE_DESCRIPTOR_BYTES
  ) {
    throwVerification(
      "invalid_shape",
      `${DESCRIPTOR_LABEL} must encode to at most ${MAX_USER_DEVICE_DESCRIPTOR_BYTES} UTF-8 bytes`,
    );
  }
  return descriptor;
}

/** The descriptor's sealed plaintext: canonical JSON, bounded in UTF-8 bytes. */
export function encodeUserDeviceDescriptor(
  descriptor: UserDeviceDescriptor,
): Uint8Array {
  return serializeDescriptor(normalizeUserDeviceDescriptor(descriptor));
}

/** The descriptor an opened plaintext encodes, or null when it is not one. */
export function decodeUserDeviceDescriptor(
  bytes: Uint8Array,
): UserDeviceDescriptor | null {
  const text = decodeUtf8OrNull(bytes);
  if (text === null) return null;
  try {
    const record = assertExactKeys(
      JSON.parse(text),
      ["os", "platform", "version"],
      DESCRIPTOR_LABEL,
    );
    if (record.version !== 1) return null;
    const descriptor = normalizeUserDeviceDescriptor({
      os: record.os,
      platform: record.platform,
    });
    const canonical = serializeKeyingCanonicalJson({
      version: 1,
      ...descriptor,
    });
    return canonical === text ? descriptor : null;
  } catch {
    return null;
  }
}

function additionalData(input: {
  readonly userId: string;
  readonly deviceId: string;
}): Uint8Array {
  return sealedDeviceFieldAad("tearleads.user-device-descriptor.aad", {
    version: 1,
    userId: input.userId,
    deviceId: input.deviceId,
  });
}

/** A sealed descriptor: canonical base64 of an IV, its plaintext, and a tag. */
export function readSealedUserDeviceDescriptor(
  value: unknown,
  label: string,
): { readonly base64: string; readonly bytes: Uint8Array } {
  return readSealedDeviceField(value, label, MAX_USER_DEVICE_DESCRIPTOR_BYTES);
}

/**
 * Seals a device's descriptor under the key epoch for that user and device.
 * A device removed from the chain cannot read one sealed after its removal.
 */
export async function sealUserDeviceDescriptor(input: {
  readonly secret: Uint8Array;
  readonly userId: string;
  readonly deviceId: string;
  readonly descriptor: UserDeviceDescriptor;
}): Promise<string> {
  return sealDeviceField({
    key: deriveUserDeviceDescriptorKey(input.secret),
    additionalData: additionalData(input),
    plaintext: encodeUserDeviceDescriptor(input.descriptor),
  });
}

export async function openUserDeviceDescriptor(input: {
  readonly secret: Uint8Array;
  readonly userId: string;
  readonly deviceId: string;
  readonly encryptedDescriptor: string;
}): Promise<UserDeviceDescriptor> {
  const sealed = readSealedUserDeviceDescriptor(
    input.encryptedDescriptor,
    DESCRIPTOR_LABEL,
  ).bytes;
  // Derived outside the guard: a malformed secret is its own refusal.
  const key = deriveUserDeviceDescriptorKey(input.secret);
  const plaintext = await openDeviceField({
    key,
    additionalData: additionalData(input),
    sealed,
  });
  const descriptor =
    plaintext === null ? null : decodeUserDeviceDescriptor(plaintext);
  if (descriptor === null) {
    throwVerification(
      "hash_mismatch",
      `${DESCRIPTOR_LABEL} does not open for this device and key epoch`,
    );
  }
  return descriptor;
}
