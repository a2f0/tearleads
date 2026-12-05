import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { USER_KEY_EPOCH_SECRET_BYTES } from "@tearleads/validators/util";
import {
  type EncapsulationKeyPair,
  generateKemKeyPair,
  ML_KEM1024_SEED_BYTES,
} from "../../encapsulation/generateKeyPair";
import { toFingerprint } from "../../primitives/fingerprint";
import { AES_256_KEY_BYTES } from "../../primitives/symmetric";
import { throwVerification } from "../core/shared";

const TEXT_ENCODER = new TextEncoder();
const HKDF_SALT = TEXT_ENCODER.encode("tearleads.user-key-epoch.hkdf-salt.v1");
const ENCAPSULATION_SEED_INFO = TEXT_ENCODER.encode(
  "tearleads.user-key-epoch.ml-kem1024-encapsulation-seed.v1",
);
const KEYRING_SEAL_INFO = TEXT_ENCODER.encode(
  "tearleads.user-key-epoch.keyring-seal.aes-256-gcm.v1",
);
const DEVICE_LABEL_INFO = TEXT_ENCODER.encode(
  "tearleads.user-key-epoch.device-label.aes-256-gcm.v1",
);
const DEVICE_DESCRIPTOR_INFO = TEXT_ENCODER.encode(
  "tearleads.user-key-epoch.device-descriptor.aes-256-gcm.v1",
);

function assertSecret(secret: Uint8Array): void {
  if (secret.byteLength !== USER_KEY_EPOCH_SECRET_BYTES) {
    throwVerification(
      "invalid_shape",
      `user key epoch secret must be ${USER_KEY_EPOCH_SECRET_BYTES} bytes`,
    );
  }
}

function derive(secret: Uint8Array, info: Uint8Array, length: number) {
  assertSecret(secret);
  return hkdf(sha256, secret, HKDF_SALT, info, length);
}

/**
 * One key epoch is one random secret. Everything the epoch needs derives from
 * it, so a device that unwraps 32 bytes holds the user encryption key pair,
 * the key that opens the keyring of predecessor epochs, and the label and
 * descriptor keys.
 */
export function createUserKeyEpochSecret(): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(USER_KEY_EPOCH_SECRET_BYTES));
}

/** The ML-KEM-1024 pair container and group wraps target during this epoch. */
export function deriveUserEncryptionKeyPair(
  secret: Uint8Array,
): EncapsulationKeyPair {
  return generateKemKeyPair(
    derive(secret, ENCAPSULATION_SEED_INFO, ML_KEM1024_SEED_BYTES),
  );
}

export function computeUserEncryptionKeyFingerprint(
  secret: Uint8Array,
): Promise<string> {
  return toFingerprint(deriveUserEncryptionKeyPair(secret).publicKey);
}

export function deriveUserKeyringSealKey(secret: Uint8Array): Uint8Array {
  return derive(secret, KEYRING_SEAL_INFO, AES_256_KEY_BYTES);
}

export function deriveUserDeviceLabelKey(secret: Uint8Array): Uint8Array {
  return derive(secret, DEVICE_LABEL_INFO, AES_256_KEY_BYTES);
}

export function deriveUserDeviceDescriptorKey(secret: Uint8Array): Uint8Array {
  return derive(secret, DEVICE_DESCRIPTOR_INFO, AES_256_KEY_BYTES);
}
