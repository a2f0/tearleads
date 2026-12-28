import { z } from "zod";
import {
  type CarriedRekeyStageTargetKind,
  CarriedRekeyStageTargetKindSchema,
} from "../response/carriedRekeyStage";
import {
  boundedNonEmptyArraySchema,
  loosePlainObject,
  uuidV4StringSchema,
} from "../schema";
import {
  MAX_STAGED_CARRIED_REKEYS,
  MAX_STAGED_CARRIED_REKEYS_CHUNK,
} from "../util";
import { ContainerMutationRequestSchema } from "./container";

export { type CarriedRekeyStageTargetKind, CarriedRekeyStageTargetKindSchema };

const CreateCarriedRekeyStageBaseFields = {
  expectedContainerIds: boundedNonEmptyArraySchema(
    uuidV4StringSchema,
    MAX_STAGED_CARRIED_REKEYS,
  ),
  organizationId: uuidV4StringSchema,
};

export const CreateCarriedRekeyStageForContainerRotationRequestSchema =
  loosePlainObject({
    ...CreateCarriedRekeyStageBaseFields,
    targetContainerId: uuidV4StringSchema,
    targetKind: z.literal("container_rotation"),
  });

export const CreateCarriedRekeyStageForPrincipalPolicyRequestSchema =
  loosePlainObject({
    ...CreateCarriedRekeyStageBaseFields,
    targetKind: z.literal("principal_policy"),
    targetPrincipalId: uuidV4StringSchema,
  });

export const CreateCarriedRekeyStageRequestSchema = z.union([
  CreateCarriedRekeyStageForContainerRotationRequestSchema,
  CreateCarriedRekeyStageForPrincipalPolicyRequestSchema,
]);

export type CreateCarriedRekeyStageRequest = z.infer<
  typeof CreateCarriedRekeyStageRequestSchema
>;

export const CarriedRekeyStageChunkEntrySchema = loosePlainObject({
  containerId: uuidV4StringSchema,
  request: ContainerMutationRequestSchema,
});

export type CarriedRekeyStageChunkEntry = z.infer<
  typeof CarriedRekeyStageChunkEntrySchema
>;

export const UploadCarriedRekeyStageChunkRequestSchema = loosePlainObject({
  entries: boundedNonEmptyArraySchema(
    CarriedRekeyStageChunkEntrySchema,
    MAX_STAGED_CARRIED_REKEYS_CHUNK,
  ),
});

export type UploadCarriedRekeyStageChunkRequest = z.infer<
  typeof UploadCarriedRekeyStageChunkRequestSchema
>;

export function isCreateCarriedRekeyStageRequest(
  value: unknown,
): value is CreateCarriedRekeyStageRequest {
  return CreateCarriedRekeyStageRequestSchema.safeParse(value).success;
}

export function isUploadCarriedRekeyStageChunkRequest(
  value: unknown,
): value is UploadCarriedRekeyStageChunkRequest {
  return UploadCarriedRekeyStageChunkRequestSchema.safeParse(value).success;
}
