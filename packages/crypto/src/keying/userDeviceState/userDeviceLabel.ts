import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  MAX_USER_DEVICE_LABEL_BYTES,
  SEALED_USER_DEVICE_LABEL_OVERHEAD_BYTES,
} from "@tearleads/validators/util";
import {
  AES_GCM_IV_BYTES,
  decryptWithDek,
  encryptWithDek,
} from "../../primitives/symmetric";
import { serializeKeyingCanonicalJson } from "../core/canonical";
import { throwVerification } from "../core/shared";
import { deriveUserDeviceLabelKey } from "./userKeyEpoch";

const TEXT_ENCODER = new TextEncoder();

function additionalData(input: {
  readonly userId: string;
  readonly deviceId: string;
}): Uint8Array {
  return TEXT_ENCODER.encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.user-device-label.aad",
      payload: { version: 1, userId: input.userId, deviceId: input.deviceId },
    }),
  );
}

const MAX_SEALED_BYTES =
  SEALED_USER_DEVICE_LABEL_OVERHEAD_BYTES + MAX_USER_DEVICE_LABEL_BYTES;

/** A sealed label is canonical base64 of an IV, 1 to 128 bytes, and a tag. */
export function readSealedUserDeviceLabel(
  value: unknown,
  label: string,
): { readonly base64: string; readonly bytes: Uint8Array } {
  if (
    typeof value !== "string" ||
    value.length > Math.ceil(MAX_SEALED_BYTES / 3) * 4
  ) {
    throwVerification("invalid_shape", `${label} must be a bounded string`);
  }
  let bytes: Uint8Array;
  try {
    bytes = base64ToBytes(value);
  } catch {
    throwVerification("invalid_shape", `${label} must be base64`);
  }
  if (
    bytesToBase64(bytes) !== value ||
    bytes.byteLength <= SEALED_USER_DEVICE_LABEL_OVERHEAD_BYTES ||
    bytes.byteLength > MAX_SEALED_BYTES
  ) {
    throwVerification(
      "invalid_shape",
      `${label} must be a canonical sealed label`,
    );
  }
  return { base64: value, bytes };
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
  const encrypted = await encryptWithDek(
    plaintext,
    deriveUserDeviceLabelKey(input.secret),
    additionalData(input),
  );
  const sealed = new Uint8Array(AES_GCM_IV_BYTES + encrypted.ciphertext.length);
  sealed.set(encrypted.iv);
  sealed.set(encrypted.ciphertext, AES_GCM_IV_BYTES);
  return bytesToBase64(sealed);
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
  const aad = additionalData(input);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(
      await decryptWithDek(
        {
          iv: sealed.slice(0, AES_GCM_IV_BYTES),
          ciphertext: sealed.slice(AES_GCM_IV_BYTES),
        },
        key,
        aad,
      ),
    );
  } catch {
    throwVerification(
      "hash_mismatch",
      "user device label does not open for this device and key epoch",
    );
  }
}
