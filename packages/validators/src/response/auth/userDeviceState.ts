import { z } from "zod";
import { loosePlainObject } from "../../schema";
import {
  SealedUserKeyringSchema,
  UserDeviceChainLinksSchema,
  UserDeviceStateHeadSchema,
  UserKeyEnvelopesSchema,
} from "../../userDeviceStateSchemas";
import { TransparencyProofEnvelopeSchema } from "../transparencyProofEnvelope";

export const CommitUserDeviceStateResponseSchema = loosePlainObject({
  head: UserDeviceStateHeadSchema,
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

export type CommitUserDeviceStateResponse = z.infer<
  typeof CommitUserDeviceStateResponseSchema
>;

/** One page of a user's chain, oldest first; `head` is null with no chain. */
export const UserDeviceChainResponseSchema = loosePlainObject({
  head: UserDeviceStateHeadSchema.nullable(),
  links: UserDeviceChainLinksSchema,
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

export type UserDeviceChainResponse = z.infer<
  typeof UserDeviceChainResponseSchema
>;

/** What only the user's own devices need: the head's envelopes and keyring. */
export const UserDeviceKeysResponseSchema = loosePlainObject({
  head: UserDeviceStateHeadSchema,
  keyEnvelopes: UserKeyEnvelopesSchema,
  sealedUserKeyring: SealedUserKeyringSchema.nullable(),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

export type UserDeviceKeysResponse = z.infer<
  typeof UserDeviceKeysResponseSchema
>;

export const UserDeviceStateErrorCodeSchema = z.literal([
  "user_device_state_conflict",
  "user_device_state_invalid",
  "user_device_state_unauthorized",
]);

export type UserDeviceStateErrorCode = z.infer<
  typeof UserDeviceStateErrorCodeSchema
>;

/** A refused commit. A body refused before verification carries no code. */
export const UserDeviceStateErrorResponseSchema = loosePlainObject({
  code: UserDeviceStateErrorCodeSchema.optional(),
  error: z.string(),
});

export type UserDeviceStateErrorResponse = z.infer<
  typeof UserDeviceStateErrorResponseSchema
>;

export function isCommitUserDeviceStateResponse(
  value: unknown,
): value is CommitUserDeviceStateResponse {
  return CommitUserDeviceStateResponseSchema.safeParse(value).success;
}

export function isUserDeviceChainResponse(
  value: unknown,
): value is UserDeviceChainResponse {
  return UserDeviceChainResponseSchema.safeParse(value).success;
}

export function isUserDeviceKeysResponse(
  value: unknown,
): value is UserDeviceKeysResponse {
  return UserDeviceKeysResponseSchema.safeParse(value).success;
}
