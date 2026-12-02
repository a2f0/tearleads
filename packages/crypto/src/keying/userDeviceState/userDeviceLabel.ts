import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { MAX_USER_DEVICE_LABEL_BYTES } from "@tearleads/validators/util";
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
  const sealed = base64ToBytes(input.encryptedLabel);
  const plaintext = await decryptWithDek(
    {
      iv: sealed.slice(0, AES_GCM_IV_BYTES),
      ciphertext: sealed.slice(AES_GCM_IV_BYTES),
    },
    deriveUserDeviceLabelKey(input.secret),
    additionalData(input),
  );
  return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
}
