import { z } from "zod";
import { arraySchema, loosePlainObject, nonEmptyStringSchema } from "../schema";
import { ErrorResponseSchema } from "./error";
import { USER_KEY_EPOCH_STALE_ERROR_CODE } from "./organizationProvisioning";

/** Whoever reads the devices of `userIds` again can wrap for their new keys. */
export const MemberKeysStaleErrorResponseSchema = loosePlainObject({
  code: z.literal(USER_KEY_EPOCH_STALE_ERROR_CODE),
  error: z.string().min(1),
  userIds: arraySchema(nonEmptyStringSchema),
});

/** Why a group was not created or deleted. */
export const OrganizationGroupConflictResponseSchema = z.union([
  ErrorResponseSchema,
  MemberKeysStaleErrorResponseSchema,
]);
