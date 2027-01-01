import { z } from "zod";
import {
  boundedPositiveIntegerSchema,
  loosePlainObject,
  schemaGuard,
} from "../schema";

const ReferencedPrincipalStateResponseShape = {
  keyEpoch: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  keyFingerprint: z.string(),
  principalId: z.string(),
  principalType: z.literal(["group", "organization"]),
  stateHash: z.string(),
  version: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
};

export const ReferencedPrincipalStateResponseSchema = loosePlainObject(
  ReferencedPrincipalStateResponseShape,
);

export type ReferencedPrincipalStateResponse = z.infer<
  typeof ReferencedPrincipalStateResponseSchema
>;

export const isReferencedPrincipalStateResponse = schemaGuard(
  ReferencedPrincipalStateResponseSchema,
);
