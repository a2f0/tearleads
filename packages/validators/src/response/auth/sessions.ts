import { z } from "zod";
import {
  arraySchema,
  loosePlainObject,
  nonEmptyStringSchema,
  schemaGuard,
  sha256HexStringSchema,
  uuidV4StringSchema,
} from "../../schema";

export const UserSessionResponseSchema = loosePlainObject({
  createdAt: z.string(),
  deviceId: uuidV4StringSchema.nullable(),
  id: sha256HexStringSchema,
  ipAddresses: arraySchema(nonEmptyStringSchema),
  isCurrent: z.boolean(),
  lastActiveAt: z.string(),
  lastActiveIp: nonEmptyStringSchema.nullable(),
  signingKeyFingerprint: z.string(),
});

export type UserSessionResponse = z.infer<typeof UserSessionResponseSchema>;

export const ListSessionsResponseSchema = loosePlainObject({
  sessions: arraySchema(UserSessionResponseSchema),
});

export type ListSessionsResponse = z.infer<typeof ListSessionsResponseSchema>;

export const DestroySessionResponseSchema = loosePlainObject({
  message: z.literal("ok"),
});

export type DestroySessionResponse = z.infer<
  typeof DestroySessionResponseSchema
>;

export const isUserSessionResponse = schemaGuard(UserSessionResponseSchema);

export const isListSessionsResponse = schemaGuard(ListSessionsResponseSchema);

export const isDestroySessionResponse = schemaGuard(
  DestroySessionResponseSchema,
);
