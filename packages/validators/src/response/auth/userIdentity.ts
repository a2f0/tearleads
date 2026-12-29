import { z } from "zod";
import { RootIdentityPopSchema } from "../../rootIdentityPopSchemas";
import { loosePlainObject, sha256HexStringSchema } from "../../schema";
import { TransparencyProofEnvelopeSchema } from "../transparencyProofEnvelope";

export const UserIdentityResponseSchema = loosePlainObject({
  encapsulationKeyFingerprint: sha256HexStringSchema,
  encapsulationPublicKey: z.string(),
  rootIdentityPop: RootIdentityPopSchema,
  signingKeyFingerprint: sha256HexStringSchema,
  signingPublicKey: z.string(),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
  userId: z.string(),
});

export type UserIdentityResponse = z.infer<typeof UserIdentityResponseSchema>;

export function isUserIdentityResponse(
  value: unknown,
): value is UserIdentityResponse {
  return UserIdentityResponseSchema.safeParse(value).success;
}
