import { z } from "zod";
import { arraySchema, loosePlainObject, uuidV4StringSchema } from "../schema";
import { MAX_STAGED_CARRIED_REKEYS } from "../util";
import { ErrorResponseSchema } from "./error";

export const CarriedRekeyStageTargetKindSchema = z.literal([
  "container_rotation",
  "principal_policy",
]);

export type CarriedRekeyStageTargetKind = z.infer<
  typeof CarriedRekeyStageTargetKindSchema
>;

export const CARRIED_REKEY_STAGE_ERROR_CODES = {
  expired: "carried_rekey_stage_expired",
  incomplete: "carried_rekey_stage_incomplete",
  limitReached: "carried_rekey_stage_limit_reached",
  notFound: "carried_rekey_stage_not_found",
  stale: "carried_rekey_stage_stale",
  targetMismatch: "carried_rekey_stage_target_mismatch",
} as const;

export const CarriedRekeyStageConflictErrorCodeSchema = z.literal([
  CARRIED_REKEY_STAGE_ERROR_CODES.expired,
  CARRIED_REKEY_STAGE_ERROR_CODES.incomplete,
  CARRIED_REKEY_STAGE_ERROR_CODES.limitReached,
  CARRIED_REKEY_STAGE_ERROR_CODES.notFound,
  CARRIED_REKEY_STAGE_ERROR_CODES.stale,
  CARRIED_REKEY_STAGE_ERROR_CODES.targetMismatch,
]);

export type CarriedRekeyStageConflictErrorCode = z.infer<
  typeof CarriedRekeyStageConflictErrorCodeSchema
>;

export const CarriedRekeyStageStatusResponseSchema = loosePlainObject({
  expectedContainerIds: arraySchema(
    uuidV4StringSchema,
    MAX_STAGED_CARRIED_REKEYS,
  ),
  expiresAt: z.string().min(1),
  missingContainerIds: arraySchema(
    uuidV4StringSchema,
    MAX_STAGED_CARRIED_REKEYS,
  ),
  organizationId: uuidV4StringSchema,
  stageId: uuidV4StringSchema,
  stagedContainerIds: arraySchema(
    uuidV4StringSchema,
    MAX_STAGED_CARRIED_REKEYS,
  ),
  staleContainerIds: arraySchema(uuidV4StringSchema, MAX_STAGED_CARRIED_REKEYS),
  targetContainerId: uuidV4StringSchema.nullable(),
  targetKind: CarriedRekeyStageTargetKindSchema,
  targetPrincipalId: uuidV4StringSchema.nullable(),
});

export type CarriedRekeyStageStatusResponse = z.infer<
  typeof CarriedRekeyStageStatusResponseSchema
>;

export const CarriedRekeyStageNotFoundErrorResponseSchema = loosePlainObject({
  code: z.literal(CARRIED_REKEY_STAGE_ERROR_CODES.notFound),
  error: z.string().min(1),
});

export type CarriedRekeyStageNotFoundErrorResponse = z.infer<
  typeof CarriedRekeyStageNotFoundErrorResponseSchema
>;

export const CarriedRekeyStageConflictErrorResponseSchema = loosePlainObject({
  code: CarriedRekeyStageConflictErrorCodeSchema,
  error: z.string().min(1),
  missingContainerIds: arraySchema(
    uuidV4StringSchema,
    MAX_STAGED_CARRIED_REKEYS,
  ).optional(),
  staleContainerIds: arraySchema(
    uuidV4StringSchema,
    MAX_STAGED_CARRIED_REKEYS,
  ).optional(),
});

export type CarriedRekeyStageConflictErrorResponse = z.infer<
  typeof CarriedRekeyStageConflictErrorResponseSchema
>;

export const CarriedRekeyStageFailureResponseSchema = z.union([
  CarriedRekeyStageConflictErrorResponseSchema,
  ErrorResponseSchema,
]);

export type CarriedRekeyStageFailureResponse = z.infer<
  typeof CarriedRekeyStageFailureResponseSchema
>;

export function isCarriedRekeyStageStatusResponse(
  value: unknown,
): value is CarriedRekeyStageStatusResponse {
  return CarriedRekeyStageStatusResponseSchema.safeParse(value).success;
}
