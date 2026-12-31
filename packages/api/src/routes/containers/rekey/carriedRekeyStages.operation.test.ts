import { test } from "bun:test";
import {
  abandonCarriedRekeyStageOperation,
  createCarriedRekeyStageOperation,
  getCarriedRekeyStageOperation,
  uploadCarriedRekeyStageChunkOperation,
} from "@tearleads/validators/operation";
import {
  buildBlobOperationRoute,
  expectRegisteredBlobOperations,
  expectRouteBoundaryErrors,
} from "../../../../test/helpers/blobs/operationRouteFixtures";
import { createCarriedRekeyStagesRoute } from "../carriedRekeyStages";

const VALID_STAGE_ID = "11111111-1111-4111-8111-111111111111";

const STAGE_BOUNDARY_CASES = [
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
] as const;

test("carried-rekey stage routes register from shared operations", () => {
  const route = buildBlobOperationRoute(createCarriedRekeyStagesRoute, "allow");
  expectRegisteredBlobOperations(route, [
    createCarriedRekeyStageOperation,
    getCarriedRekeyStageOperation,
    uploadCarriedRekeyStageChunkOperation,
    abandonCarriedRekeyStageOperation,
  ]);
});

test("carried-rekey stage routes authenticate before boundary parsing", async () => {
  await expectRouteBoundaryErrors(
    createCarriedRekeyStagesRoute,
    "unauthorized",
    STAGE_BOUNDARY_CASES,
    { error: "Unauthorized", status: 401 },
  );
});

test("carried-rekey stage routes reject invalid inputs at the boundary", async () => {
  await expectRouteBoundaryErrors(
    createCarriedRekeyStagesRoute,
    "allow",
    STAGE_BOUNDARY_CASES,
    { error: "Invalid request", status: 400 },
  );
});

test("carried-rekey stage routes reject malformed JSON bodies", async () => {
  await expectRouteBoundaryErrors(
    createCarriedRekeyStagesRoute,
    "allow",
    [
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
    { error: "Invalid request", status: 400 },
  );
});
