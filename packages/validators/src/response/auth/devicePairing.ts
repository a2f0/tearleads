import { z } from "zod";
import {
  devicePairingIdSchema,
  devicePairingStatusTokenSchema,
} from "../../request/auth/devicePairing";
import {
  boundedNonEmptyStringSchema,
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

const ISO_TIMESTAMP_MAX_LENGTH = 64;

export const CreateDevicePairingResponseSchema = loosePlainObject({
  expiresAt: boundedNonEmptyStringSchema(ISO_TIMESTAMP_MAX_LENGTH),
  pairingId: devicePairingIdSchema,
  statusToken: devicePairingStatusTokenSchema,
});

export type CreateDevicePairingResponse = z.infer<
  typeof CreateDevicePairingResponseSchema
>;

export const GetDevicePairingResponseSchema = loosePlainObject({
  deviceId: uuidV4StringSchema,
  encapsulationPublicKey: fixedLengthBase64BytesSchema(
    ML_KEM1024_PUBLIC_KEY_BYTES,
  ),
  expiresAt: boundedNonEmptyStringSchema(ISO_TIMESTAMP_MAX_LENGTH),
  pairingId: devicePairingIdSchema,
  sealedDescriptor: sealedUserDeviceDescriptorSchema,
  selfSignature: fixedLengthBase64BytesSchema(ML_DSA87_SIGNATURE_BYTES),
  signingPublicKey: fixedLengthBase64BytesSchema(ML_DSA87_PUBLIC_KEY_BYTES),
});

export type GetDevicePairingResponse = z.infer<
  typeof GetDevicePairingResponseSchema
>;

export const CompleteDevicePairingResponseSchema = loosePlainObject({
  pairingId: devicePairingIdSchema,
  status: z.literal("completed"),
});

export type CompleteDevicePairingResponse = z.infer<
  typeof CompleteDevicePairingResponseSchema
>;

export const PendingDevicePairingStatusResponseSchema = loosePlainObject({
  expiresAt: boundedNonEmptyStringSchema(ISO_TIMESTAMP_MAX_LENGTH),
  pairingId: devicePairingIdSchema,
  status: z.literal("pending"),
});

export const CompletedDevicePairingStatusResponseSchema = loosePlainObject({
  approvalTag: sha256HexStringSchema,
  expiresAt: boundedNonEmptyStringSchema(ISO_TIMESTAMP_MAX_LENGTH),
  headStateHash: sha256HexStringSchema,
  pairingId: devicePairingIdSchema,
  rootRecoveryPublicKey: fixedLengthBase64BytesSchema(
    ML_KEM1024_PUBLIC_KEY_BYTES,
  ),
  rootSigningPublicKey: fixedLengthBase64BytesSchema(ML_DSA87_PUBLIC_KEY_BYTES),
  status: z.literal("completed"),
  userId: uuidV4StringSchema,
});

export const DevicePairingStatusResponseSchema = z.union([
  PendingDevicePairingStatusResponseSchema,
  CompletedDevicePairingStatusResponseSchema,
]);

export type DevicePairingStatusResponse = z.infer<
  typeof DevicePairingStatusResponseSchema
>;

export const CancelDevicePairingResponseSchema = loosePlainObject({
  cancelled: z.literal(true),
});

export type CancelDevicePairingResponse = z.infer<
  typeof CancelDevicePairingResponseSchema
>;

export function isCreateDevicePairingResponse(
  value: unknown,
): value is CreateDevicePairingResponse {
  return CreateDevicePairingResponseSchema.safeParse(value).success;
}

export function isGetDevicePairingResponse(
  value: unknown,
): value is GetDevicePairingResponse {
  return GetDevicePairingResponseSchema.safeParse(value).success;
}

export function isCompleteDevicePairingResponse(
  value: unknown,
): value is CompleteDevicePairingResponse {
  return CompleteDevicePairingResponseSchema.safeParse(value).success;
}

export function isDevicePairingStatusResponse(
  value: unknown,
): value is DevicePairingStatusResponse {
  return DevicePairingStatusResponseSchema.safeParse(value).success;
}

export function isCancelDevicePairingResponse(
  value: unknown,
): value is CancelDevicePairingResponse {
  return CancelDevicePairingResponseSchema.safeParse(value).success;
}
