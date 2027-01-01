import {
  abandonCarriedRekeyStageOperation,
  createCarriedRekeyStageOperation,
  getCarriedRekeyStageOperation,
  uploadCarriedRekeyStageChunkOperation,
} from "@tearleads/validators/operation";
import { registerOperationBoundarySuite } from "../../../../test/helpers/blobs/operationRouteFixtures";
import { createCarriedRekeyStagesRoute } from "../carriedRekeyStages";

const VALID_STAGE_ID = "11111111-1111-4111-8111-111111111111";

registerOperationBoundarySuite({
  boundaryCases: [
    {
      body: "{}",
      method: createCarriedRekeyStageOperation.method,
      path: "/containers/carried-rekey-stages",
    },
    {
      method: getCarriedRekeyStageOperation.method,
      path: "/containers/carried-rekey-stages/not-a-uuid",
    },
    {
      body: "{}",
      method: uploadCarriedRekeyStageChunkOperation.method,
      path: `/containers/carried-rekey-stages/${VALID_STAGE_ID}/chunks`,
    },
    {
      method: abandonCarriedRekeyStageOperation.method,
      path: "/containers/carried-rekey-stages/not-a-uuid",
    },
  ],
  factory: createCarriedRekeyStagesRoute,
  label: "carried-rekey stage routes",
  malformedJsonCases: [
    {
      body: "{",
      method: createCarriedRekeyStageOperation.method,
      path: "/containers/carried-rekey-stages",
    },
    {
      body: "{",
      method: uploadCarriedRekeyStageChunkOperation.method,
      path: `/containers/carried-rekey-stages/${VALID_STAGE_ID}/chunks`,
    },
  ],
  operations: [
    createCarriedRekeyStageOperation,
    getCarriedRekeyStageOperation,
    uploadCarriedRekeyStageChunkOperation,
    abandonCarriedRekeyStageOperation,
  ],
});
