import type { z } from "zod";
import {
  authChallengeHexStringSchema,
  loosePlainObject,
  schemaGuard,
} from "../../schema";
import { ErrorResponseSchema, isErrorResponse } from "../error";

export const ChallengeResponseSchema = loosePlainObject({
  challenge: authChallengeHexStringSchema,
});

export type ChallengeResponse = z.infer<typeof ChallengeResponseSchema>;

export const isChallengeResponse = schemaGuard(ChallengeResponseSchema);

export const ChallengeErrorResponseSchema = ErrorResponseSchema;
export type ChallengeErrorResponse = z.infer<
  typeof ChallengeErrorResponseSchema
>;
export const isChallengeErrorResponse = isErrorResponse;
