import { z } from "zod";
import {
  CreateCarriedRekeyStageRequestSchema,
  isCreateCarriedRekeyStageRequest,
  isUploadCarriedRekeyStageChunkRequest,
  UploadCarriedRekeyStageChunkRequestSchema,
} from "../request";
import {
  CarriedRekeyStageConflictErrorResponseSchema,
  CarriedRekeyStageNotFoundErrorResponseSchema,
  CarriedRekeyStageStatusResponseSchema,
  isCarriedRekeyStageStatusResponse,
} from "../response";
import { uuidV4StringSchema } from "../schema";
import {
  defineHttpOperation,
  defineJsonOperation,
  operationFailures,
} from "./definition";

const EmptyCarriedRekeyStagePathParamsSchema = z.strictObject({});

export const CarriedRekeyStagePathParamsSchema = z.strictObject({
  stageId: uuidV4StringSchema,
});

export type CarriedRekeyStagePathParams = z.infer<
  typeof CarriedRekeyStagePathParamsSchema
>;

const carriedRekeyStageFailures = operationFailures(
  [400, 401, 402, 403, 404, 409, 500],
  {
    404: CarriedRekeyStageNotFoundErrorResponseSchema,
    409: CarriedRekeyStageConflictErrorResponseSchema,
  },
);

export const createCarriedRekeyStageOperation = defineJsonOperation({
  auth: "session",
  body: CreateCarriedRekeyStageRequestSchema,
  ...operationFailures([400, 401, 402, 403, 404, 409, 500], {
    409: CarriedRekeyStageConflictErrorResponseSchema,
  }),
  id: "containers.carriedRekeyStages.create",
  summary: "Create a carried descendant rekey stage",
  description:
    "Opens an uncommitted stage for uploading carried descendant `container.rekey` requests in bounded chunks (up to 64 per request and 1,024 total) before promoting them atomically with a container rotation or group policy rematerialization. Requires direct organization access and active sync eligibility; nothing becomes visible until promotion commits.",
  method: "POST",
  params: EmptyCarriedRekeyStagePathParamsSchema,
  path: "/containers/carried-rekey-stages",
  responses: { 201: CarriedRekeyStageStatusResponseSchema },
});

export const getCarriedRekeyStageOperation = defineJsonOperation({
  auth: "session",
  ...carriedRekeyStageFailures,
  id: "containers.carriedRekeyStages.get",
  summary: "Get carried descendant rekey stage status",
  description:
    "Returns an owned carried-rekey stage's upload progress (`stagedContainerIds`, `missingContainerIds`) and parent-first `staleContainerIds` (covering direct manifest head advances, cited `principalPolicyRefs` or `referencedUserDeviceHeads` advances, and cascading child citations after a staged parent is re-signed).",
  method: "GET",
  params: CarriedRekeyStagePathParamsSchema,
  path: "/containers/carried-rekey-stages/{stageId}",
  responses: { 200: CarriedRekeyStageStatusResponseSchema },
});

export const uploadCarriedRekeyStageChunkOperation = defineJsonOperation({
  auth: "session",
  body: UploadCarriedRekeyStageChunkRequestSchema,
  ...carriedRekeyStageFailures,
  id: "containers.carriedRekeyStages.uploadChunk",
  summary: "Upload or re-sign a chunk of staged carried rekeys",
  description:
    "Idempotently upserts up to 64 signed descendant `container.rekey` requests into an owned, unexpired carried-rekey stage. Uploading an existing `containerId` replaces its staged payload for parent-first re-signing after concurrent state changes, and returns updated stage progress and staleness.",
  method: "PUT",
  params: CarriedRekeyStagePathParamsSchema,
  path: "/containers/carried-rekey-stages/{stageId}/chunks",
  responses: { 200: CarriedRekeyStageStatusResponseSchema },
});

export const abandonCarriedRekeyStageOperation = defineHttpOperation({
  auth: "session",
  emptyResponseStatuses: [204],
  ...operationFailures([400, 401, 403, 404, 500], {
    404: CarriedRekeyStageNotFoundErrorResponseSchema,
  }),
  id: "containers.carriedRekeyStages.abandon",
  summary: "Abandon a carried descendant rekey stage",
  description:
    "Deletes an owned uncommitted carried-rekey stage and all of its staged entries immediately.",
  method: "DELETE",
  params: CarriedRekeyStagePathParamsSchema,
  path: "/containers/carried-rekey-stages/{stageId}",
  responses: {},
});

export const isCreateCarriedRekeyStageOperationRequest =
  isCreateCarriedRekeyStageRequest;
export const isUploadCarriedRekeyStageChunkOperationRequest =
  isUploadCarriedRekeyStageChunkRequest;
export const isCarriedRekeyStageStatusOperationResponse =
  isCarriedRekeyStageStatusResponse;
