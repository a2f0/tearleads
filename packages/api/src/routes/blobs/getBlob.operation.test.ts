import { test } from "bun:test";
import { getBlobBytesOperation } from "@tearleads/validators/operation";
import {
  buildBlobOperationRoute,
  expectRegisteredBlobOperations,
  expectRouteBoundaryErrors,
} from "../../../test/helpers/blobs/operationRouteFixtures";
import { createGetBlobRoute } from "./getBlob";

const INVALID_BLOB_PATH = "/blobs/invalid/bytes";

test("blob bytes route registers from the shared operation", () => {
  expectRegisteredBlobOperations(
    buildBlobOperationRoute(createGetBlobRoute, "allow"),
    [getBlobBytesOperation],
  );
});

test("blob bytes route authenticates before boundary parsing", async () => {
  await expectRouteBoundaryErrors(
    createGetBlobRoute,
    "unauthorized",
    [{ method: getBlobBytesOperation.method, path: INVALID_BLOB_PATH }],
    { error: "Unauthorized", status: 401 },
  );
});

test("blob bytes route rejects invalid path parameters at the boundary", async () => {
  await expectRouteBoundaryErrors(
    createGetBlobRoute,
    "allow",
    [{ method: getBlobBytesOperation.method, path: INVALID_BLOB_PATH }],
    { error: "Invalid request", status: 400 },
  );
});
