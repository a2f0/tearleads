import type { z } from "zod";
import { loosePlainObject } from "../../schema";
import {
  SealedUserKeyringSchema,
  UserDeviceStateLinkSchema,
  UserKeyEnvelopesSchema,
} from "../../userDeviceStateSchemas";

/** The next state of the caller's device chain, with what it commits to. */
export const CommitUserDeviceStateRequestSchema = loosePlainObject({
  keyEnvelopes: UserKeyEnvelopesSchema,
  link: UserDeviceStateLinkSchema,
  sealedUserKeyring: SealedUserKeyringSchema.nullable(),
});

export type CommitUserDeviceStateRequest = z.infer<
  typeof CommitUserDeviceStateRequestSchema
>;

export function isCommitUserDeviceStateRequest(
  value: unknown,
): value is CommitUserDeviceStateRequest {
  return CommitUserDeviceStateRequestSchema.safeParse(value).success;
}
