import { z } from "zod";
import {
  boundedNonEmptyStringSchema,
  boundedPositiveIntegerSchema,
  nonEmptyStringSchema,
  schemaGuard,
  sha256HexStringSchema,
  signedTimeSchema,
  uuidV4StringSchema,
} from "../schema";
import { MAX_ACCESS_EVENT_NAME_LENGTH } from "./protocol";

/**
 * The exact signed head of the organization's reserved Members group that the
 * member saw when asking. Removing anyone from Members rotates its key epoch,
 * so a request stays current only while the member has stayed in Members
 * since this head: a request from an earlier membership never is.
 */
export const OrganizationLeaveRequestMembersHeadSchema = z.strictObject({
  principalId: uuidV4StringSchema,
  version: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  keyEpoch: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  stateHash: nonEmptyStringSchema,
  keyFingerprint: nonEmptyStringSchema,
});

export type OrganizationLeaveRequestMembersHead = z.infer<
  typeof OrganizationLeaveRequestMembersHeadSchema
>;

/**
 * A member's signed request to leave an organization. Signed with the member's
 * identity key so an administrator can tell the request came from the member,
 * not from the server, and bound to the Members head the member saw so it
 * cannot outlive their membership. It authorizes nothing by itself: leaving
 * still needs an administrator to sign the member's removal from the
 * organization's groups.
 */
export const OrganizationLeaveRequestSchema = z.strictObject({
  organizationId: uuidV4StringSchema,
  userId: uuidV4StringSchema,
  requestedAt: signedTimeSchema("requestedAt"),
  membersHead: OrganizationLeaveRequestMembersHeadSchema,
  signerDeviceId: boundedNonEmptyStringSchema(MAX_ACCESS_EVENT_NAME_LENGTH),
  signerKeyFingerprint: sha256HexStringSchema,
  signature: nonEmptyStringSchema,
});

export type OrganizationLeaveRequest = z.infer<
  typeof OrganizationLeaveRequestSchema
>;

export const isOrganizationLeaveRequest = schemaGuard(
  OrganizationLeaveRequestSchema,
);
