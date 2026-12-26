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
    [
      {
        body: "{}",
        method: bindBlobAttachmentOperation.method,
        path: BIND_PATH,
      },
    ],
    { error: "Unauthorized", status: 401 },
  );
});

test("blob attachment routes reject invalid bodies at the boundary", async () => {
  await expectRouteBoundaryErrors(
    createBlobMutationsRoute,
    "allow",
    [
      {
        body: "{}",
        method: bindBlobAttachmentOperation.method,
        path: BIND_PATH,
      },
      {
        body: "{}",
        method: detachBlobAttachmentOperation.method,
        path: DETACH_PATH,
      },
    ],
    { error: "Invalid request", status: 400 },
  );
});

test("blob attachment routes return JSON for malformed request bodies", async () => {
  await expectRouteBoundaryErrors(
    createBlobMutationsRoute,
    "allow",
    [
      {
        body: "{",
        method: bindBlobAttachmentOperation.method,
        path: BIND_PATH,
      },
    ],
    { error: "Invalid request", status: 400 },
  );
});
