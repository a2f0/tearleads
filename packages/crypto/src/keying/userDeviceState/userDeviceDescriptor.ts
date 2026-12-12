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
 * operating system. It is a claim by whichever active device last wrote it,
 * never attested, and is sealed under the key epoch like a label, so only the
 * user's own active devices read it.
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

/**
 * Format characters, general category `Cf` as of Unicode 16.0: bidi overrides
 * and isolates, zero-width spaces and joiners, the byte order mark, and the
 * like. They draw nothing or reorder the text beside them. Listed rather than
 * matched with `\p{Cf}`, so this reader and the Rust one in
 * `tearleads-engine/src/auth/device_keys.rs` refuse the same characters
 * whatever Unicode version their runtime ships.
 */
const FORMAT_CHARACTER_RANGES: readonly (readonly [number, number])[] = [
  [0x00ad, 0x00ad],
  [0x0600, 0x0605],
  [0x061c, 0x061c],
  [0x06dd, 0x06dd],
  [0x070f, 0x070f],
  [0x0890, 0x0891],
  [0x08e2, 0x08e2],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
  [0x110bd, 0x110bd],
  [0x110cd, 0x110cd],
  [0x13430, 0x1343f],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0001, 0xe0001],
  [0xe0020, 0xe007f],
];

/**
 * A control character (`Cc`: C0, DEL, and C1) or a format character (`Cf`).
 * The new device chooses its operating system name, and the approval prompt
 * and the Devices list show it, so it may hold neither.
 */
function hasRefusedCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
    if (
      FORMAT_CHARACTER_RANGES.some(([low, high]) => code >= low && code <= high)
    ) {
      return true;
    }
  }
  return false;
}

function isDescriptorOsText(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value === value.trim() &&
    value.isWellFormed() &&
    !hasRefusedCharacter(value)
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
 * Why a descriptor cannot be sealed: an unknown platform, an operating system
 * name that is not plain trimmed text, or one too long for its own bound or,
 * once JSON escapes are counted, for the sealed plaintext's.
 */
export type UserDeviceDescriptorRefusal =
  | "unsupported_platform"
  | "os_not_plain_text"
  | "too_long";

type DescriptorCheck =
  | { readonly ok: true; readonly descriptor: UserDeviceDescriptor }
  | { readonly ok: false; readonly refusal: UserDeviceDescriptorRefusal };

function checkDescriptor(record: {
  readonly platform: unknown;
  readonly os: unknown;
}): DescriptorCheck {
  const { os, platform } = record;
  if (!isUserDevicePlatform(platform)) {
    return { ok: false, refusal: "unsupported_platform" };
  }
  if (os === null) return { ok: true, descriptor: { platform, os } };
  if (!isDescriptorOsText(os)) {
    return { ok: false, refusal: "os_not_plain_text" };
  }
  const descriptor = { platform, os };
  if (
    TEXT_ENCODER.encode(os).byteLength > MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES ||
    serializeDescriptor(descriptor).byteLength >
      MAX_USER_DEVICE_DESCRIPTOR_BYTES
  ) {
    return { ok: false, refusal: "too_long" };
  }
  return { ok: true, descriptor };
}

/** What stops a descriptor from sealing, or null when nothing does. */
export function userDeviceDescriptorRefusal(descriptor: {
  readonly platform: unknown;
  readonly os: unknown;
}): UserDeviceDescriptorRefusal | null {
  const check = checkDescriptor(descriptor);
  return check.ok ? null : check.refusal;
}

const REFUSAL_MESSAGES = {
  os_not_plain_text: `${DESCRIPTOR_LABEL}.os must be null or trimmed text without control or format characters`,
  too_long: `${DESCRIPTOR_LABEL}.os must be at most ${MAX_USER_DEVICE_DESCRIPTOR_OS_BYTES} UTF-8 bytes, and the descriptor at most ${MAX_USER_DEVICE_DESCRIPTOR_BYTES} once encoded`,
  unsupported_platform: `${DESCRIPTOR_LABEL}.platform is unsupported`,
} as const satisfies Record<UserDeviceDescriptorRefusal, string>;

/**
 * Refuses a descriptor {@link userDeviceDescriptorRefusal} names a reason
 * for, so every normalized descriptor seals.
 */
export function normalizeUserDeviceDescriptor(
  value: unknown,
): UserDeviceDescriptor {
  const record = assertExactKeys(value, ["os", "platform"], DESCRIPTOR_LABEL);
  const check = checkDescriptor(record);
  if (!check.ok)
    throwVerification("invalid_shape", REFUSAL_MESSAGES[check.refusal]);
  return check.descriptor;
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
