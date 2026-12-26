import { test } from "bun:test";
import {
  bindBlobAttachmentOperation,
  detachBlobAttachmentOperation,
} from "@tearleads/validators/operation";
import {
  buildBlobOperationRoute,
  expectRegisteredBlobOperations,
  expectRouteBoundaryErrors,
} from "../../../test/helpers/blobs/operationRouteFixtures";
import { createBlobMutationsRoute } from "./mutations";

const BIND_PATH = "/blobs/blob-1/attachment-bindings";
const DETACH_PATH = "/blobs/blob-1/attachment-bindings/binding-1/detach";
const EMPTY_BIND_CASE = {
  body: "{}",
  method: bindBlobAttachmentOperation.method,
  path: BIND_PATH,
} as const;
const EMPTY_DETACH_CASE = {
  body: "{}",
  method: detachBlobAttachmentOperation.method,
  path: DETACH_PATH,
} as const;

test("blob attachment routes register from shared operations", () => {
  expectRegisteredBlobOperations(
    buildBlobOperationRoute(createBlobMutationsRoute, "allow"),
    [bindBlobAttachmentOperation, detachBlobAttachmentOperation],
  );
});

test("blob attachment routes authenticate before body validation", async () => {
  await expectRouteBoundaryErrors(
    createBlobMutationsRoute,
    "unauthorized",
    [EMPTY_BIND_CASE],
    { error: "Unauthorized", status: 401 },
  );
});

test("blob attachment routes reject invalid bodies at the boundary", async () => {
  await expectRouteBoundaryErrors(
    createBlobMutationsRoute,
    "allow",
    [EMPTY_BIND_CASE, EMPTY_DETACH_CASE],
    { error: "Invalid request", status: 400 },
  );
});

test("blob attachment routes return JSON for malformed request bodies", async () => {
  await expectRouteBoundaryErrors(
    createBlobMutationsRoute,
    "allow",
    [{ ...EMPTY_BIND_CASE, body: "{" }],
    { error: "Invalid request", status: 400 },
  );
});
