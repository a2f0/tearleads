import { z } from "zod";
import { arraySchema, loosePlainObject } from "../schema";

/**
 * One organization the session user belongs to, as the user's own conduit to
 * it. This is product state, not access authority: signed group policies and
 * container grants decide access. `syncPaused` is the user's own choice to hold
 * this organization's content sync on their devices; it changes nothing on
 * the server's access path. `leaveRequestedAt` is when the user asked the
 * organization's administrators to remove them, or null.
 * `isPersonalOrganizationOwner` marks the user's personal organization, which
 * cannot be left.
 */
export const OrganizationMembershipResponseSchema = loosePlainObject({
  isPersonalOrganizationOwner: z.boolean(),
  leaveRequestedAt: z.string().nullable(),
  organizationId: z.string(),
  syncPaused: z.boolean(),
});

export type OrganizationMembershipResponse = z.infer<
  typeof OrganizationMembershipResponseSchema
>;

/**
 * Every organization whose roster lists the session user as active.
 * `revision` is an opaque token that is equal for two lists exactly when
 * their rows are equal. The realtime acknowledgement reports the current one,
 * so a client holding the same revision does not read the list again.
 */
export const OrganizationMembershipsResponseSchema = loosePlainObject({
  memberships: arraySchema(OrganizationMembershipResponseSchema),
  revision: z.string().optional(),
});

export type OrganizationMembershipsResponse = z.infer<
  typeof OrganizationMembershipsResponseSchema
>;

export function isOrganizationMembershipResponse(
  value: unknown,
): value is OrganizationMembershipResponse {
  return OrganizationMembershipResponseSchema.safeParse(value).success;
}

export function isOrganizationMembershipsResponse(
  value: unknown,
): value is OrganizationMembershipsResponse {
  return OrganizationMembershipsResponseSchema.safeParse(value).success;
}
