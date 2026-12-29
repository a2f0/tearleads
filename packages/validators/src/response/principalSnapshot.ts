import { z } from "zod";
import {
  arraySchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonNegativeIntegerSchema,
  sha256HexStringSchema,
} from "../schema";
import { MAX_USER_KEY_EPOCH } from "../util";
import { TransparencyProofEnvelopeSchema } from "./transparencyProofEnvelope";

export const PrincipalStateExternalAuthorityResponseSchema = loosePlainObject({
  keyEpoch: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  keyFingerprint: z.string(),
  principalId: z.string(),
  principalType: z.literal("group"),
  stateHash: z.string(),
  version: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
});

export type PrincipalStateExternalAuthorityResponse = z.infer<
  typeof PrincipalStateExternalAuthorityResponseSchema
>;

export const PrincipalStateResponseSchema = loosePlainObject({
  createdAt: z.string(),
  encapsulationPublicKey: z.string(),
  externalAuthority: PrincipalStateExternalAuthorityResponseSchema.nullable(),
  grantCount: nonNegativeIntegerSchema,
  grantRoot: z.string(),
  keyEpoch: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  keyFingerprint: z.string(),
  memberCount: nonNegativeIntegerSchema,
  memberEnvelopesRoot: z.string(),
  membershipMode: z.literal("projection"),
  membershipRoot: z.string(),
  payloadCiphertextHash: z.string(),
  prevStateHash: z.string().nullable(),
  principalId: z.string(),
  principalType: z.literal(["group", "organization"]),
  projectionRoot: z.string(),
  signature: z.string(),
  signedAt: z.string(),
  signerDeviceId: z.string(),
  signerUserId: z.string(),
  signerUserKeyFingerprint: z.string(),
  stateHash: z.string(),
  version: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
});

export type PrincipalStateResponse = z.infer<
  typeof PrincipalStateResponseSchema
>;

export const PrincipalProjectionMemberResponseSchema = loosePlainObject({
  identityBundleFingerprint: sha256HexStringSchema,
  role: z.literal(["member", "admin"]),
  userId: z.string(),
});

export type PrincipalProjectionMemberResponse = z.infer<
  typeof PrincipalProjectionMemberResponseSchema
>;

export const PrincipalContainerGrantResponseSchema = loosePlainObject({
  accessLevel: z.literal(["admin", "read", "write"]),
  containerId: z.string(),
});

export type PrincipalContainerGrantResponse = z.infer<
  typeof PrincipalContainerGrantResponseSchema
>;

/**
 * A payload beside its state: only the ciphertext, which the reader checks
 * against the state's signed `payloadCiphertextHash` (#2903 P23).
 */
export const PrincipalStatePayloadResponseSchema = loosePlainObject({
  ciphertext: z.string(),
});

export type PrincipalStatePayloadResponse = z.infer<
  typeof PrincipalStatePayloadResponseSchema
>;

export const PrincipalMemberEnvelopeResponseSchema = loosePlainObject({
  kemCipherText: z.string(),
  memberKeyFingerprint: z.string(),
  userDeviceStateHash: sha256HexStringSchema,
  userId: z.string(),
  userKeyEpoch: boundedPositiveIntegerSchema(MAX_USER_KEY_EPOCH),
  wrappedKey: z.string(),
});

export type PrincipalMemberEnvelopeResponse = z.infer<
  typeof PrincipalMemberEnvelopeResponseSchema
>;

export const CurrentPrincipalMemberEnvelopesResponseSchema = loosePlainObject({
  envelopes: arraySchema(PrincipalMemberEnvelopeResponseSchema),
  epoch: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  principalId: z.string(),
  principalType: z.literal(["group", "organization"]),
  stateHash: z.string(),
  transparencyProof: TransparencyProofEnvelopeSchema.optional(),
});

export type CurrentPrincipalMemberEnvelopesResponse = z.infer<
  typeof CurrentPrincipalMemberEnvelopesResponseSchema
>;

export const PrincipalPolicyStateChainEntryResponseSchema = loosePlainObject({
  grants: arraySchema(PrincipalContainerGrantResponseSchema),
  projection: arraySchema(PrincipalProjectionMemberResponseSchema),
  state: PrincipalStateResponseSchema,
});

export type PrincipalPolicyStateChainEntryResponse = z.infer<
  typeof PrincipalPolicyStateChainEntryResponseSchema
>;

export const PrincipalPolicySnapshotResponseSchema = loosePlainObject({
  currentGrants: arraySchema(PrincipalContainerGrantResponseSchema),
  currentProjection: arraySchema(PrincipalProjectionMemberResponseSchema),
  currentState: PrincipalStateResponseSchema,
  previousStates: arraySchema(PrincipalPolicyStateChainEntryResponseSchema),
});

export type PrincipalPolicySnapshotResponse = z.infer<
  typeof PrincipalPolicySnapshotResponseSchema
>;

export function isPrincipalStateResponse(
  value: unknown,
): value is PrincipalStateResponse {
  return PrincipalStateResponseSchema.safeParse(value).success;
}

export function isPrincipalStatePayloadResponse(
  value: unknown,
): value is PrincipalStatePayloadResponse {
  return PrincipalStatePayloadResponseSchema.safeParse(value).success;
}

export function isCurrentPrincipalMemberEnvelopesResponse(
  value: unknown,
): value is CurrentPrincipalMemberEnvelopesResponse {
  return CurrentPrincipalMemberEnvelopesResponseSchema.safeParse(value).success;
}

export function isPrincipalPolicyStateChainEntryResponse(
  value: unknown,
): value is PrincipalPolicyStateChainEntryResponse {
  return PrincipalPolicyStateChainEntryResponseSchema.safeParse(value).success;
}
