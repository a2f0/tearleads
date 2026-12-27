import { test } from "bun:test";
import {
  getBlobBytesOperation,
  reportMissingBlobBytesOperation,
} from "@tearleads/validators/operation";
import {
  buildBlobOperationRoute,
  expectRegisteredBlobOperations,
  expectRouteBoundaryErrors,
} from "../../../test/helpers/blobs/operationRouteFixtures";
import { createGetBlobRoute } from "./getBlob";

const INVALID_BLOB_PATHS = [
  { method: getBlobBytesOperation.method, path: "/blobs/invalid/bytes" },
  {
    method: reportMissingBlobBytesOperation.method,
    path: "/blobs/invalid/report-missing",
  },
];

test("blob bytes route registers from the shared operations", () => {
  expectRegisteredBlobOperations(
    buildBlobOperationRoute(createGetBlobRoute, "allow"),
    [getBlobBytesOperation, reportMissingBlobBytesOperation],
  );
});

test("blob bytes route authenticates before boundary parsing", async () => {
  await expectRouteBoundaryErrors(
    createGetBlobRoute,
    "unauthorized",
    INVALID_BLOB_PATHS,
    { error: "Unauthorized", status: 401 },
  );
});

test("blob bytes route rejects invalid path parameters at the boundary", async () => {
  await expectRouteBoundaryErrors(
    createGetBlobRoute,
    "allow",
    INVALID_BLOB_PATHS,
    { error: "Invalid request", status: 400 },
  );
});
