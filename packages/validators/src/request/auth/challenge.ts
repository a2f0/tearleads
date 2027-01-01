import type { z } from "zod";
import {
  loosePlainObject,
  schemaGuard,
  sha256HexStringSchema,
} from "../../schema";

export const ChallengeRequestSchema = loosePlainObject({
  fingerprint: sha256HexStringSchema,
});

export type ChallengeRequest = z.infer<typeof ChallengeRequestSchema>;

export const isChallengeRequest = schemaGuard(ChallengeRequestSchema);
