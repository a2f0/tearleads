import { z } from "zod";
import { principalStateRoots } from "../response/principalSnapshot";
import {
  arraySchema,
  boundedNonEmptyStringSchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  schemaGuard,
  sha256HexStringSchema,
  signedTimeSchema,
  uuidV4StringSchema,
} from "../schema";
import { MAX_ACCESS_EVENT_NAME_LENGTH, MAX_USER_KEY_EPOCH } from "../util";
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
  ...principalStateRoots,
  principalId: uuidV4StringSchema,
  principalType: z.literal(["group", "organization"]),
  projectionRoot: z.string(),
  signature: z.string(),
  signedAt: signedTimeSchema("signedAt"),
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

export const isPutPrincipalPolicyRequest = schemaGuard(
  PutPrincipalPolicyRequestSchema,
);

export const isOrganizationPrincipalPolicyRequest = schemaGuard(
  OrganizationPrincipalPolicyRequestSchema,
);

export const isCommitOrganizationGroupPolicyRequest = schemaGuard(
  CommitOrganizationGroupPolicyRequestSchema,
);
