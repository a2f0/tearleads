import { expect, test } from "bun:test";
import {
  getMultipartBlobStageOperation,
  initiateMultipartBlobStageOperation,
} from "@tearleads/validators/operation";
import {
  buildBlobOperationRoute,
  expectRegisteredBlobOperations,
  expectRouteBoundaryErrors,
} from "../../../test/helpers/blobs/operationRouteFixtures";
import { createMultipartBlobStageRoute } from "./multipartStage";

const CONTROL_BOUNDARY_CASES = [
  {
    body: "{}",
    method: initiateMultipartBlobStageOperation.method,
    path: "/blobs/stages/multipart",
  },
  {
    method: getMultipartBlobStageOperation.method,
    path: "/blobs/stages/multipart/invalid",
  },
] as const;

test("multipart control routes register from shared operations", () => {
  const route = buildBlobOperationRoute(createMultipartBlobStageRoute, "allow");
  expectRegisteredBlobOperations(route, [
    initiateMultipartBlobStageOperation,
    getMultipartBlobStageOperation,
  ]);
  // An attachment bind completes a stage, and parts go directly to object storage.
  expect(
    route.routes.some(
      ({ path }) => path.endsWith("/complete") || path.endsWith("/bytes"),
    ),
  ).toBe(false);
});

test("multipart control routes authenticate before boundary parsing", async () => {
  await expectRouteBoundaryErrors(
    createMultipartBlobStageRoute,
    "unauthorized",
    CONTROL_BOUNDARY_CASES,
    { error: "Unauthorized", status: 401 },
  );
});

test("multipart control routes reject invalid inputs at the boundary", async () => {
  await expectRouteBoundaryErrors(
    createMultipartBlobStageRoute,
    "allow",
    CONTROL_BOUNDARY_CASES,
    { error: "Invalid request", status: 400 },
  );
});

test("multipart initiation returns JSON for malformed request bodies", async () => {
  await expectRouteBoundaryErrors(
    createMultipartBlobStageRoute,
    "allow",
    [
      {
        body: "{",
        method: initiateMultipartBlobStageOperation.method,
        path: "/blobs/stages/multipart",
      },
    ],
    { error: "Invalid request", status: 400 },
  );
});
