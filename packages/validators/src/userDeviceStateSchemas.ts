import { z } from "zod";
import { registerJsonSchemaFragment } from "./jsonSchema";
import {
  arraySchema,
  boundedPositiveIntegerSchema,
  boundedStringSchema,
  fixedLengthBase64BytesSchema,
  loosePlainObject,
  sha256HexStringSchema,
  uuidV4StringSchema,
} from "./schema";
import {
  base64Length,
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
} from "./util/protocol";
import {
  MAX_USER_DEVICE_DESCRIPTOR_BYTES,
  MAX_USER_DEVICE_LABEL_BYTES,
  MAX_USER_DEVICE_STATE_VERSION,
  MAX_USER_DEVICES,
  MAX_USER_KEY_EPOCH,
  SEALED_USER_DEVICE_LABEL_OVERHEAD_BYTES,
  sealedUserKeyringBytes,
  USER_DEVICE_CHAIN_PAGE_LIMIT,
  USER_DEVICE_STATE_SUITE,
  USER_KEY_EPOCH_SECRET_BYTES,
  USER_KEYRING_SEAL_SUITE,
} from "./util/userDeviceStateWire";

/**
 * Wire shapes of a user's signed device state (#3503), shared by requests and
 * responses. They bound a payload before any cryptographic work;
 * `@tearleads/crypto` is the parser that decides whether a state is valid.
 */
const ML_KEM1024_CIPHERTEXT_BYTES = 1568;
const AES_GCM_IV_BYTES = 12;
const AES_GCM_TAG_BYTES = 16;
const SIGNED_AT_LENGTH = 24;

/**
 * A device's platform and operating system, sealed for the user's devices (in
 * a state) or for the approving device (in a pairing rendezvous), or null.
 */
export const sealedUserDeviceDescriptorSchema = boundedStringSchema(
  base64Length(
    SEALED_USER_DEVICE_LABEL_OVERHEAD_BYTES + MAX_USER_DEVICE_DESCRIPTOR_BYTES,
  ),
).nullable();

const UserDeviceEntrySchema = loosePlainObject({
  addedAt: boundedStringSchema(SIGNED_AT_LENGTH),
  deviceId: uuidV4StringSchema,
  encapsulationKeyFingerprint: sha256HexStringSchema,
  encryptedDescriptor: sealedUserDeviceDescriptorSchema,
  encryptedLabel: boundedStringSchema(
    base64Length(
      SEALED_USER_DEVICE_LABEL_OVERHEAD_BYTES + MAX_USER_DEVICE_LABEL_BYTES,
    ),
  ).nullable(),
  signingKeyFingerprint: sha256HexStringSchema,
});

export const SignedUserDeviceStateSchema = loosePlainObject({
  devices: arraySchema(UserDeviceEntrySchema, MAX_USER_DEVICES),
  keyEnvelopesHash: sha256HexStringSchema,
  keyEpoch: boundedPositiveIntegerSchema(MAX_USER_KEY_EPOCH),
  prevStateHash: sha256HexStringSchema.nullable(),
  rootRecoveryKeyFingerprint: sha256HexStringSchema,
  rootSigningKeyFingerprint: sha256HexStringSchema,
  sealedUserKeyringHash: sha256HexStringSchema.nullable(),
  signature: fixedLengthBase64BytesSchema(ML_DSA87_SIGNATURE_BYTES),
  signedAt: boundedStringSchema(SIGNED_AT_LENGTH),
  signerDeviceId: uuidV4StringSchema.nullable(),
  signerKeyFingerprint: sha256HexStringSchema,
  signerKind: z.literal(["device", "root"]),
  suite: z.literal(USER_DEVICE_STATE_SUITE),
  userEncryptionKeyFingerprint: sha256HexStringSchema,
  userId: uuidV4StringSchema,
  version: boundedPositiveIntegerSchema(MAX_USER_DEVICE_STATE_VERSION),
});

const UserDevicePublicKeysSchema = loosePlainObject({
  deviceId: uuidV4StringSchema,
  encapsulationPublicKey: fixedLengthBase64BytesSchema(
    ML_KEM1024_PUBLIC_KEY_BYTES,
  ),
  signingPublicKey: fixedLengthBase64BytesSchema(ML_DSA87_PUBLIC_KEY_BYTES),
});

export const UserDeviceStateLinkSchema = loosePlainObject({
  addedDeviceKeys: arraySchema(UserDevicePublicKeysSchema, MAX_USER_DEVICES),
  state: SignedUserDeviceStateSchema,
  userEncryptionPublicKey: fixedLengthBase64BytesSchema(
    ML_KEM1024_PUBLIC_KEY_BYTES,
  ).nullable(),
});

export const UserKeyEnvelopeSchema = loosePlainObject({
  deviceId: uuidV4StringSchema.nullable(),
  kemCipherText: fixedLengthBase64BytesSchema(ML_KEM1024_CIPHERTEXT_BYTES),
  recipientKeyFingerprint: sha256HexStringSchema,
  recipientKind: z.literal(["device", "recovery"]),
  wrappedKey: fixedLengthBase64BytesSchema(
    USER_KEY_EPOCH_SECRET_BYTES + AES_GCM_TAG_BYTES,
  ),
});

export const UserKeyEnvelopesSchema = arraySchema(
  UserKeyEnvelopeSchema,
  MAX_USER_DEVICES + 1,
);

/** A keyring exists from key epoch 2, the first with a predecessor. */
const sealingKeyEpochSchema = registerJsonSchemaFragment(
  z.custom<number>(
    (value) =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 2 &&
      value <= MAX_USER_KEY_EPOCH,
  ),
  { maximum: MAX_USER_KEY_EPOCH, minimum: 2, type: "integer" },
);

export const SealedUserKeyringSchema = loosePlainObject({
  iv: fixedLengthBase64BytesSchema(AES_GCM_IV_BYTES),
  keyEpoch: sealingKeyEpochSchema,
  sealed: boundedStringSchema(
    base64Length(sealedUserKeyringBytes(MAX_USER_KEY_EPOCH)),
  ),
  sealingSuite: z.literal(USER_KEYRING_SEAL_SUITE),
  userEncryptionKeyFingerprint: sha256HexStringSchema,
  userId: uuidV4StringSchema,
  version: z.literal(1),
});

export const UserDeviceStateHeadSchema = loosePlainObject({
  stateHash: sha256HexStringSchema,
  userId: uuidV4StringSchema,
  version: boundedPositiveIntegerSchema(MAX_USER_DEVICE_STATE_VERSION),
});

export const UserDeviceChainLinksSchema = arraySchema(
  UserDeviceStateLinkSchema,
  USER_DEVICE_CHAIN_PAGE_LIMIT,
);
