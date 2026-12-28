import type { CarriedRekeyStageStatusResponse } from "@tearleads/validators/response";
import {
  type AbandonCarriedRekeyStageInput,
  abandonCarriedRekeyStageWorkflow,
  type CleanupExpiredCarriedRekeyStagesInput,
  type CleanupExpiredCarriedRekeyStagesResult,
  type CreateCarriedRekeyStageInput,
  cleanupExpiredCarriedRekeyStagesWorkflow,
  createCarriedRekeyStageWorkflow,
  type GetCarriedRekeyStageInput,
  getCarriedRekeyStageWorkflow,
  type UploadCarriedRekeyStageChunkInput,
  uploadCarriedRekeyStageChunkWorkflow,
} from "../../workflows/containers/carriedRekeyStages";
import { createDatabaseWorkflowService } from "../databaseWorkflowService";

export { CarriedRekeyStageError } from "../../workflows/containers/carriedRekeyStages";

export const createCarriedRekeyStage = createDatabaseWorkflowService<
  CreateCarriedRekeyStageInput,
  CarriedRekeyStageStatusResponse
>(createCarriedRekeyStageWorkflow);

export const getCarriedRekeyStage = createDatabaseWorkflowService<
  GetCarriedRekeyStageInput,
  CarriedRekeyStageStatusResponse
>(getCarriedRekeyStageWorkflow);

export const uploadCarriedRekeyStageChunk = createDatabaseWorkflowService<
  UploadCarriedRekeyStageChunkInput,
  CarriedRekeyStageStatusResponse
>(uploadCarriedRekeyStageChunkWorkflow);

export const abandonCarriedRekeyStage = createDatabaseWorkflowService<
  AbandonCarriedRekeyStageInput,
  void
>(abandonCarriedRekeyStageWorkflow);

export const cleanupExpiredCarriedRekeyStages = createDatabaseWorkflowService<
  CleanupExpiredCarriedRekeyStagesInput | undefined,
  CleanupExpiredCarriedRekeyStagesResult
>((db, input) => cleanupExpiredCarriedRekeyStagesWorkflow(db, input ?? {}));
