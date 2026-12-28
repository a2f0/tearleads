import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonNegativeIntegerSchema,
  sha256HexStringSchema,
  uuidV4StringSchema,
} from "../schema";
import {
  CANONICAL_SIGNED_AT_PATTERN,
  isCanonicalSignedAt,
  MAX_ACCESS_EVENT_NAME_LENGTH,
  MAX_USER_KEY_EPOCH,
  SIGNED_AT_CONTRACT,
} from "../util";
import { ContainerMutationRequestSchema } from "./container";

const PrincipalProjectionMemberRequestSchema = loosePlainObject({
  identityBundleFingerprint: sha256HexStringSchema,
  role: z.literal(["member", "admin"]),
  userId: uuidV4StringSchema,
});

export type PrincipalProjectionMemberRequest = z.infer<
  typeof PrincipalProjectionMemberRequestSchema
>;

export const PrincipalContainerGrantRequestSchema = loosePlainObject({
  accessLevel: z.literal(["admin", "read", "write"]),
  containerId: uuidV4StringSchema,
});

export type PrincipalContainerGrantRequest = z.infer<
  typeof PrincipalContainerGrantRequestSchema
>;

const PrincipalStateExternalAuthorityRequestSchema = loosePlainObject({
  keyEpoch: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  keyFingerprint: z.string(),
  principalId: uuidV4StringSchema,
  principalType: z.literal("group"),
  stateHash: z.string(),
  version: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
});

const PrincipalStateRequestSchema = loosePlainObject({
  encapsulationPublicKey: z.string(),
  externalAuthority: PrincipalStateExternalAuthorityRequestSchema.nullable(),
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
  principalId: uuidV4StringSchema,
  principalType: z.literal(["group", "organization"]),
  projectionRoot: z.string(),
  signature: z.string(),
  signedAt: registerJsonSchemaFragment(
    z.string().refine(isCanonicalSignedAt, {
      message: `signedAt must be ${SIGNED_AT_CONTRACT}`,
    }),
    { pattern: CANONICAL_SIGNED_AT_PATTERN.source, type: "string" },
  ),
  signerDeviceId: boundedNonEmptyStringSchema(MAX_ACCESS_EVENT_NAME_LENGTH),
  signerUserId: uuidV4StringSchema,
  signerUserKeyFingerprint: z.string(),
  version: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
});

export type PrincipalStateRequest = z.infer<typeof PrincipalStateRequestSchema>;

/**
 * Only the ciphertext: the signed state's `payloadCiphertextHash` commits to
 * it, and the cipher suite is fixed (#2903 P23).
 */
const PrincipalStateEncryptedPayloadRequestSchema = loosePlainObject({
  ciphertext: z.string(),
});

export type PrincipalStateEncryptedPayloadRequest = z.infer<
  typeof PrincipalStateEncryptedPayloadRequestSchema
>;

const PrincipalMemberEnvelopeRequestSchema = loosePlainObject({
  kemCipherText: z.string(),
  memberKeyFingerprint: z.string(),
  userDeviceStateHash: sha256HexStringSchema,
  userId: uuidV4StringSchema,
  userKeyEpoch: boundedPositiveIntegerSchema(MAX_USER_KEY_EPOCH),
  wrappedKey: z.string(),
});

export type PrincipalMemberEnvelopeRequest = z.infer<
  typeof PrincipalMemberEnvelopeRequestSchema
>;

export const PutPrincipalPolicyRequestSchema = loosePlainObject({
  carriedRekeyStageId: uuidV4StringSchema.optional(),
  containerMutations: arraySchema(ContainerMutationRequestSchema).optional(),
  encryptedPayload: PrincipalStateEncryptedPayloadRequestSchema,
  grants: arraySchema(PrincipalContainerGrantRequestSchema),
  memberEnvelopes: arraySchema(PrincipalMemberEnvelopeRequestSchema),
  projection: arraySchema(PrincipalProjectionMemberRequestSchema),
  state: PrincipalStateRequestSchema,
});

export type PutPrincipalPolicyRequest = z.infer<
  typeof PutPrincipalPolicyRequestSchema
>;

export const OrganizationPrincipalPolicyRequestSchema = loosePlainObject({
  containerMutations: arraySchema(ContainerMutationRequestSchema, 0).optional(),
  encryptedPayload: PrincipalStateEncryptedPayloadRequestSchema,
  grants: arraySchema(PrincipalContainerGrantRequestSchema),
  memberEnvelopes: arraySchema(PrincipalMemberEnvelopeRequestSchema),
  projection: arraySchema(PrincipalProjectionMemberRequestSchema),
  state: PrincipalStateRequestSchema,
});

export type OrganizationPrincipalPolicyRequest = z.infer<
  typeof OrganizationPrincipalPolicyRequestSchema
>;

export const CommitOrganizationGroupPolicyRequestSchema = loosePlainObject({
  groupPolicy: PutPrincipalPolicyRequestSchema,
  memberPolicy: PutPrincipalPolicyRequestSchema.optional(),
  organizationPolicy: OrganizationPrincipalPolicyRequestSchema,
});

export type CommitOrganizationGroupPolicyRequest = z.infer<
  typeof CommitOrganizationGroupPolicyRequestSchema
>;

export function isPutPrincipalPolicyRequest(
  value: unknown,
): value is PutPrincipalPolicyRequest {
  return PutPrincipalPolicyRequestSchema.safeParse(value).success;
}

export function isOrganizationPrincipalPolicyRequest(
  value: unknown,
): value is OrganizationPrincipalPolicyRequest {
  return OrganizationPrincipalPolicyRequestSchema.safeParse(value).success;
}

export function isCommitOrganizationGroupPolicyRequest(
  value: unknown,
): value is CommitOrganizationGroupPolicyRequest {
  return CommitOrganizationGroupPolicyRequestSchema.safeParse(value).success;
}
