import { z } from "zod";
import { registerJsonSchemaFragment } from "../../jsonSchema";
import {
  fixedLengthBase64BytesSchema,
  loosePlainObject,
  sha256HexStringSchema,
  uuidV4StringSchema,
} from "../../schema";
import { sealedUserDeviceDescriptorSchema } from "../../userDeviceStateSchemas";
import {
  ML_DSA87_PUBLIC_KEY_BYTES,
  ML_DSA87_SIGNATURE_BYTES,
  ML_KEM1024_PUBLIC_KEY_BYTES,
} from "../../util/protocol";

const DEVICE_PAIRING_ID_LENGTH = 32;
const DEVICE_PAIRING_ID_PATTERN = "^[0-9a-f]{32}$";
const DEVICE_PAIRING_ID_REGEX = /^[0-9a-f]{32}$/;

/** 128-bit rendezvous pairing identifier in lowercase hex. */
export const devicePairingIdSchema = registerJsonSchemaFragment(
  z.custom<string>(
    (value) => typeof value === "string" && DEVICE_PAIRING_ID_REGEX.test(value),
  ),
  {
    maxLength: DEVICE_PAIRING_ID_LENGTH,
    minLength: DEVICE_PAIRING_ID_LENGTH,
    pattern: DEVICE_PAIRING_ID_PATTERN,
    type: "string",
  },
);

/** Opaque 256-bit bearer token held only by the initiating new device. */
export const devicePairingStatusTokenSchema = sha256HexStringSchema;

/** Unauthenticated request from a new device opening a pairing rendezvous. */
export const CreateDevicePairingRequestSchema = loosePlainObject({
  deviceId: uuidV4StringSchema,
  encapsulationPublicKey: fixedLengthBase64BytesSchema(
    ML_KEM1024_PUBLIC_KEY_BYTES,
  ),
  sealedDescriptor: sealedUserDeviceDescriptorSchema,
  selfSignature: fixedLengthBase64BytesSchema(ML_DSA87_SIGNATURE_BYTES),
  signingPublicKey: fixedLengthBase64BytesSchema(ML_DSA87_PUBLIC_KEY_BYTES),
});

export type CreateDevicePairingRequest = z.infer<
  typeof CreateDevicePairingRequestSchema
>;

export function isCreateDevicePairingRequest(
  value: unknown,
): value is CreateDevicePairingRequest {
  return CreateDevicePairingRequestSchema.safeParse(value).success;
}

/** Authenticated request from an existing device completing a pairing session. */
export const CompleteDevicePairingRequestSchema = loosePlainObject({
  approvalTag: sha256HexStringSchema,
  headStateHash: sha256HexStringSchema,
  rootRecoveryPublicKey: fixedLengthBase64BytesSchema(
    ML_KEM1024_PUBLIC_KEY_BYTES,
  ),
  rootSigningPublicKey: fixedLengthBase64BytesSchema(ML_DSA87_PUBLIC_KEY_BYTES),
  userId: uuidV4StringSchema,
});

export type CompleteDevicePairingRequest = z.infer<
  typeof CompleteDevicePairingRequestSchema
>;

export function isCompleteDevicePairingRequest(
  value: unknown,
): value is CompleteDevicePairingRequest {
  return CompleteDevicePairingRequestSchema.safeParse(value).success;
}
