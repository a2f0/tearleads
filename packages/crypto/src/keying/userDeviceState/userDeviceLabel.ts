import { MAX_USER_DEVICE_LABEL_BYTES } from "@tearleads/validators/util";
import { keyingDomainBytes } from "../core/canonical";
import { throwVerification } from "../core/shared";
import {
  decodeUtf8OrNull,
  openDeviceField,
  readSealedDeviceField,
  sealDeviceField,
} from "./sealedDeviceField";
import { deriveUserDeviceLabelKey } from "./userKeyEpoch";

const TEXT_ENCODER = new TextEncoder();

function additionalData(input: {
  readonly userId: string;
  readonly deviceId: string;
}): Uint8Array {
  return keyingDomainBytes("tearleads.user-device-label.aad", {
    version: 1,
    userId: input.userId,
    deviceId: input.deviceId,
  });
}

/** A sealed label is canonical base64 of an IV, 1 to 128 bytes, and a tag. */
function readSealedUserDeviceLabel(
  value: unknown,
  label: string,
): { readonly base64: string; readonly bytes: Uint8Array } {
  return readSealedDeviceField(value, label, MAX_USER_DEVICE_LABEL_BYTES);
}

/**
 * Seals a device's display name under the key epoch, as the 12-byte IV followed
 * by the ciphertext. The server stores it and cannot read it; a device removed
 * from the chain cannot read labels sealed after its removal.
 */
export async function sealUserDeviceLabel(input: {
  readonly secret: Uint8Array;
  readonly userId: string;
  readonly deviceId: string;
  readonly label: string;
}): Promise<string> {
  const plaintext = TEXT_ENCODER.encode(input.label);
  if (
    !input.label.isWellFormed() ||
    plaintext.byteLength === 0 ||
    plaintext.byteLength > MAX_USER_DEVICE_LABEL_BYTES
  ) {
    throwVerification(
      "invalid_shape",
      `user device label must be 1 to ${MAX_USER_DEVICE_LABEL_BYTES} UTF-8 bytes`,
    );
  }
  return sealDeviceField({
    key: deriveUserDeviceLabelKey(input.secret),
    additionalData: additionalData(input),
    plaintext,
  });
}

export async function openUserDeviceLabel(input: {
  readonly secret: Uint8Array;
  readonly userId: string;
  readonly deviceId: string;
  readonly encryptedLabel: string;
}): Promise<string> {
  const sealed = readSealedUserDeviceLabel(
    input.encryptedLabel,
    "user device label",
  ).bytes;
  // Derived outside the guard: a malformed secret is its own refusal, not a
  // label that failed to open.
  const key = deriveUserDeviceLabelKey(input.secret);
  const plaintext = await openDeviceField({
    key,
    additionalData: additionalData(input),
    sealed,
  });
  const label = plaintext === null ? null : decodeUtf8OrNull(plaintext);
  if (label === null) {
    throwVerification(
      "hash_mismatch",
      "user device label does not open for this device and key epoch",
    );
  }
  return label;
}
