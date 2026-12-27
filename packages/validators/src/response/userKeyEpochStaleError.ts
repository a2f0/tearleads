import { z } from "zod";
import { arraySchema, loosePlainObject, nonEmptyStringSchema } from "../schema";
import { ErrorResponseSchema } from "./error";

/**
 * Error `code` of a 409 for a new policy state that wraps its key for a key that a
 * member no longer uses. Certifies that nothing was committed.
 */
export const USER_KEY_EPOCH_STALE_ERROR_CODE = "user_key_epoch_stale";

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
