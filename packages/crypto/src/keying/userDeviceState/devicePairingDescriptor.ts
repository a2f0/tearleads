import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hexToBytes } from "../../primitives/hex";
import { AES_256_KEY_BYTES } from "../../primitives/symmetric";
import { throwVerification } from "../core/shared";
import {
  openDeviceField,
  sealDeviceField,
  sealedDeviceFieldAad,
} from "./sealedDeviceField";
import {
  decodeUserDeviceDescriptor,
  encodeUserDeviceDescriptor,
  readSealedUserDeviceDescriptor,
  type UserDeviceDescriptor,
} from "./userDeviceDescriptor";

/**
 * A new device's descriptor rides the pairing rendezvous sealed under a key
 * derived from the pairing nonce. The nonce travels only out of band, in the
 * QR code or pasted token, so the server stores the descriptor and cannot read
 * or alter it; the approving device opens it to prefill its prompt.
 */
const TEXT_ENCODER = new TextEncoder();
const HKDF_SALT = TEXT_ENCODER.encode(
  "tearleads.device-pairing.descriptor.hkdf-salt.v1",
);
const HKDF_INFO = TEXT_ENCODER.encode(
  "tearleads.device-pairing.descriptor.aes-256-gcm.v1",
);
const LOWER_HEX_32 = /^[0-9a-f]{32}$/;
const LABEL = "device pairing descriptor";

function pairingDescriptorKey(pairingNonceHex: string): Uint8Array {
  if (!LOWER_HEX_32.test(pairingNonceHex)) {
    throwVerification(
      "invalid_shape",
      "Device pairing nonce must be 32 lowercase hex characters",
    );
  }
  return hkdf(
    sha256,
    hexToBytes(pairingNonceHex),
    HKDF_SALT,
    HKDF_INFO,
    AES_256_KEY_BYTES,
  );
}

function additionalData(deviceId: string): Uint8Array {
  return sealedDeviceFieldAad("tearleads.device-pairing.descriptor.aad", {
    version: 1,
    deviceId,
  });
}

/** New device: seals its descriptor for the device that will approve it. */
export async function sealDevicePairingDescriptor(input: {
  readonly pairingNonceHex: string;
  readonly deviceId: string;
  readonly descriptor: UserDeviceDescriptor;
}): Promise<string> {
  return sealDeviceField({
    key: pairingDescriptorKey(input.pairingNonceHex),
    additionalData: additionalData(input.deviceId),
    plaintext: encodeUserDeviceDescriptor(input.descriptor),
  });
}

/**
 * Approving device: opens the descriptor the new device sealed. A value that
 * does not open under the scanned nonce for this device is refused, since only
 * the server could have put it there.
 */
export async function openDevicePairingDescriptor(input: {
  readonly pairingNonceHex: string;
  readonly deviceId: string;
  readonly sealedDescriptor: string;
}): Promise<UserDeviceDescriptor> {
  const sealed = readSealedUserDeviceDescriptor(
    input.sealedDescriptor,
    LABEL,
  ).bytes;
  const plaintext = await openDeviceField({
    key: pairingDescriptorKey(input.pairingNonceHex),
    additionalData: additionalData(input.deviceId),
    sealed,
  });
  const descriptor =
    plaintext === null ? null : decodeUserDeviceDescriptor(plaintext);
  if (descriptor === null) {
    throwVerification(
      "hash_mismatch",
      `${LABEL} does not open under this pairing nonce`,
    );
  }
  return descriptor;
}
