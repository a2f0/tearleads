import { expect, test } from "bun:test";
import {
  CreateCarriedRekeyStageRequestSchema,
  UploadCarriedRekeyStageChunkRequestSchema,
} from "../request";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  CarriedRekeyStageConflictErrorResponseSchema,
  CarriedRekeyStageFailureResponseSchema,
  CarriedRekeyStageNotFoundErrorResponseSchema,
  CarriedRekeyStageStatusResponseSchema,
  ContainerRotationFailureResponseSchema,
} from "../response";
import {
  MAX_STAGED_CARRIED_REKEYS,
  MAX_STAGED_CARRIED_REKEYS_CHUNK,
} from "../util";
import {
  abandonCarriedRekeyStageOperation,
  CarriedRekeyStagePathParamsSchema,
  createCarriedRekeyStageOperation,
  getCarriedRekeyStageOperation,
  uploadCarriedRekeyStageChunkOperation,
} from "./carriedRekeyStages";
import { operationRequestPath, operationRoutePath } from "./definition";
import { openApiDocument } from "./openapi/openApi";
import { expectSessionContracts } from "./operationContract.testUtils";

const stageId = "11111111-1111-4111-8111-111111111111";
const organizationId = "22222222-2222-4222-8222-222222222222";
const targetContainerId = "33333333-3333-4333-8333-333333333333";
const targetPrincipalId = "44444444-4444-4444-8444-444444444444";
const childContainerId = "55555555-5555-4555-8555-555555555555";
const stageFailureStatuses = [400, 401, 402, 403, 404, 409, 500, 503];

test("carried-rekey stage operations own their shared HTTP contracts", () => {
  expectSessionContracts([
    [
      createCarriedRekeyStageOperation,
      "containers.carriedRekeyStages.create",
      "POST",
      stageFailureStatuses,
      {
        body: CreateCarriedRekeyStageRequestSchema,
        responses: { 201: CarriedRekeyStageStatusResponseSchema },
      },
      { 409: CarriedRekeyStageFailureResponseSchema },
    ],
    [
      getCarriedRekeyStageOperation,
      "containers.carriedRekeyStages.get",
      "GET",
      stageFailureStatuses,
      {
        params: CarriedRekeyStagePathParamsSchema,
        responses: { 200: CarriedRekeyStageStatusResponseSchema },
      },
      {
        404: CarriedRekeyStageNotFoundErrorResponseSchema,
        409: CarriedRekeyStageFailureResponseSchema,
      },
    ],
    [
      uploadCarriedRekeyStageChunkOperation,
      "containers.carriedRekeyStages.uploadChunk",
      "PUT",
      stageFailureStatuses,
      {
        body: UploadCarriedRekeyStageChunkRequestSchema,
        params: CarriedRekeyStagePathParamsSchema,
        responses: { 200: CarriedRekeyStageStatusResponseSchema },
      },
      {
        404: CarriedRekeyStageNotFoundErrorResponseSchema,
        409: CarriedRekeyStageFailureResponseSchema,
      },
    ],
    [
      abandonCarriedRekeyStageOperation,
      "containers.carriedRekeyStages.abandon",
      "DELETE",
      [400, 401, 403, 404, 500, 503],
      {
        params: CarriedRekeyStagePathParamsSchema,
        responses: {},
      },
      { 404: CarriedRekeyStageNotFoundErrorResponseSchema },
    ],
  ]);
});

test("carried-rekey stage paths derive from shared operations", () => {
  expect(operationRoutePath(createCarriedRekeyStageOperation)).toBe(
    "/containers/carried-rekey-stages",
  );
  expect(operationRequestPath(createCarriedRekeyStageOperation, {})).toBe(
    "/containers/carried-rekey-stages",
  );
  expect(operationRoutePath(getCarriedRekeyStageOperation)).toBe(
    "/containers/carried-rekey-stages/:stageId",
  );
  expect(operationRequestPath(getCarriedRekeyStageOperation, { stageId })).toBe(
    `/containers/carried-rekey-stages/${stageId}`,
  );
  expect(operationRoutePath(uploadCarriedRekeyStageChunkOperation)).toBe(
    "/containers/carried-rekey-stages/:stageId/chunks",
  );
  expect(
    operationRequestPath(uploadCarriedRekeyStageChunkOperation, { stageId }),
  ).toBe(`/containers/carried-rekey-stages/${stageId}/chunks`);
  expect(
    operationRequestPath(abandonCarriedRekeyStageOperation, { stageId }),
  ).toBe(`/containers/carried-rekey-stages/${stageId}`);
  expect(() =>
    operationRequestPath(getCarriedRekeyStageOperation, { stageId: "bad" }),
  ).toThrow("Invalid path parameters for containers.carriedRekeyStages.get");
});

test("carried-rekey stage requests enforce target discrimination and ceilings", () => {
  expect(
    CreateCarriedRekeyStageRequestSchema.safeParse({
      expectedContainerIds: [childContainerId],
      organizationId,
      targetContainerId,
      targetKind: "container_rotation",
    }).success,
  ).toBe(true);
  expect(
    CreateCarriedRekeyStageRequestSchema.safeParse({
      expectedContainerIds: [childContainerId],
      organizationId,
      targetKind: "principal_policy",
      targetPrincipalId,
    }).success,
  ).toBe(true);
  expect(
    CreateCarriedRekeyStageRequestSchema.safeParse({
      expectedContainerIds: [],
      organizationId,
      targetContainerId,
      targetKind: "container_rotation",
    }).success,
  ).toBe(false);
  expect(
    CreateCarriedRekeyStageRequestSchema.safeParse({
      expectedContainerIds: Array.from(
        { length: MAX_STAGED_CARRIED_REKEYS + 1 },
        () => childContainerId,
      ),
      organizationId,
      targetContainerId,
      targetKind: "container_rotation",
    }).success,
  ).toBe(false);
  expect(
    CreateCarriedRekeyStageRequestSchema.safeParse({
      expectedContainerIds: [childContainerId],
      organizationId,
      targetKind: "container_rotation",
      targetPrincipalId,
    }).success,
  ).toBe(false);

  const validEntry = {
    containerId: childContainerId,
    request: {
      body: {},
      event: {},
      expectedManifestHash: "a".repeat(64),
      keyEpoch: {},
      keyring: null,
      predecessorBridge: null,
      principalPolicyRefs: [],
      wraps: [],
    },
  };
  expect(
    UploadCarriedRekeyStageChunkRequestSchema.safeParse({
      entries: Array.from(
        { length: MAX_STAGED_CARRIED_REKEYS_CHUNK },
        () => validEntry,
      ),
    }).success,
  ).toBe(true);
  expect(
    UploadCarriedRekeyStageChunkRequestSchema.safeParse({ entries: [] })
      .success,
  ).toBe(false);
  expect(
    UploadCarriedRekeyStageChunkRequestSchema.safeParse({
      entries: Array.from(
        { length: MAX_STAGED_CARRIED_REKEYS_CHUNK + 1 },
        () => validEntry,
      ),
    }).success,
  ).toBe(false);
});

test("carried-rekey stage failure and OpenAPI contracts stay bounded", () => {
  for (const code of Object.values(CARRIED_REKEY_STAGE_ERROR_CODES)) {
    expect(
      CarriedRekeyStageConflictErrorResponseSchema.safeParse({
        code,
        error: "Conflict",
      }).success,
    ).toBe(true);
  }
  expect(
    CarriedRekeyStageFailureResponseSchema.safeParse({
      error: "Organization is being purged",
    }).success,
  ).toBe(true);
  expect(
    ContainerRotationFailureResponseSchema.safeParse({
      code: CARRIED_REKEY_STAGE_ERROR_CODES.stale,
      error: "Stage stale",
      staleContainerIds: [childContainerId],
    }).success,
  ).toBe(true);
  expect(
    openApiDocument.paths["/containers/carried-rekey-stages"]?.post
      ?.operationId,
  ).toBe("containers.carriedRekeyStages.create");
  expect(
    openApiDocument.paths["/containers/carried-rekey-stages/{stageId}"]?.get
      ?.operationId,
  ).toBe("containers.carriedRekeyStages.get");
  expect(
    openApiDocument.paths["/containers/carried-rekey-stages/{stageId}/chunks"]
      ?.put?.operationId,
  ).toBe("containers.carriedRekeyStages.uploadChunk");
  expect(
    openApiDocument.paths["/containers/carried-rekey-stages/{stageId}"]?.delete
      ?.operationId,
  ).toBe("containers.carriedRekeyStages.abandon");
});
