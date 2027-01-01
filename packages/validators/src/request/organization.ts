import { z } from "zod";
import { loosePlainObject, schemaGuard, uuidV4StringSchema } from "../schema";
import {
  OrganizationPrincipalPolicyRequestSchema,
  PutPrincipalPolicyRequestSchema,
} from "./principal";

const CreateOrganizationGroupRequestShape = {
  groupId: uuidV4StringSchema,
  initialGroupPolicy: PutPrincipalPolicyRequestSchema,
};

export const CreateOrganizationGroupRequestSchema = z.strictObject(
  CreateOrganizationGroupRequestShape,
);

export const CreateOrganizationGroupWithPolicyRequestSchema = z.strictObject({
  ...CreateOrganizationGroupRequestShape,
  organizationPolicy: OrganizationPrincipalPolicyRequestSchema,
});

export type CreateOrganizationGroupRequest = z.infer<
  typeof CreateOrganizationGroupRequestSchema
>;

export type CreateOrganizationGroupWithPolicyRequest = z.infer<
  typeof CreateOrganizationGroupWithPolicyRequestSchema
>;

export const DeleteOrganizationGroupRequestSchema = loosePlainObject({
  organizationPolicy: OrganizationPrincipalPolicyRequestSchema,
});

export type DeleteOrganizationGroupRequest = z.infer<
  typeof DeleteOrganizationGroupRequestSchema
>;

export const OrganizationReadModelQuerySchema = loosePlainObject({
  cursor: z.string().optional(),
});

export type OrganizationReadModelQuery = z.infer<
  typeof OrganizationReadModelQuerySchema
>;

/**
 * The organization read-model cursor a mutation's caller holds, as the query
 * of a mutation that may stamp the read model. It stays out of the body, which
 * a stored receipt binds, so a retry carrying a newer cursor still replays.
 */
export const OrganizationReadModelHeldCursorQuerySchema = loosePlainObject({
  readModelCursor: z.string().optional(),
});

export type OrganizationReadModelHeldCursorQuery = z.infer<
  typeof OrganizationReadModelHeldCursorQuerySchema
>;

export const UpdateOrganizationRosterEntryRequestSchema = loosePlainObject({
  profileDocumentId: uuidV4StringSchema.nullable(),
});

export type UpdateOrganizationRosterEntryRequest = z.infer<
  typeof UpdateOrganizationRosterEntryRequestSchema
>;

/** An administrator's two-factor requirement for one roster member. */
export const UpdateOrganizationRosterTwoFactorRequestSchema = z.strictObject({
  required: z.boolean(),
});

export type UpdateOrganizationRosterTwoFactorRequest = z.infer<
  typeof UpdateOrganizationRosterTwoFactorRequestSchema
>;

/** The session user's own choice for one organization they belong to. */
export const UpdateOrganizationMembershipRequestSchema = z.strictObject({
  syncPaused: z.boolean(),
});

export type UpdateOrganizationMembershipRequest = z.infer<
  typeof UpdateOrganizationMembershipRequestSchema
>;

export const UpdateOrganizationProfileRequestSchema = loosePlainObject({
  profileDocumentId: uuidV4StringSchema.nullable(),
});

export type UpdateOrganizationProfileRequest = z.infer<
  typeof UpdateOrganizationProfileRequestSchema
>;

export const isCreateOrganizationGroupRequest = schemaGuard(
  CreateOrganizationGroupRequestSchema,
);

export const isCreateOrganizationGroupWithPolicyRequest = schemaGuard(
  CreateOrganizationGroupWithPolicyRequestSchema,
);

export const isDeleteOrganizationGroupRequest = schemaGuard(
  DeleteOrganizationGroupRequestSchema,
);

export const isUpdateOrganizationRosterTwoFactorRequest = schemaGuard(
  UpdateOrganizationRosterTwoFactorRequestSchema,
);

export const isUpdateOrganizationRosterEntryRequest = schemaGuard(
  UpdateOrganizationRosterEntryRequestSchema,
);

export const isUpdateOrganizationMembershipRequest = schemaGuard(
  UpdateOrganizationMembershipRequestSchema,
);

export const isUpdateOrganizationProfileRequest = schemaGuard(
  UpdateOrganizationProfileRequestSchema,
);
