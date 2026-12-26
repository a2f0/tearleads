import { test } from "bun:test";
import {
  getRecoverableDocumentAttachmentBytesOperation,
  getRecoverableDocumentAttachmentDownloadOperation,
  listDocumentAttachmentsOperation,
  listRecoverableDocumentAttachmentsOperation,
} from "@tearleads/validators/operation";
import {
  assertRouteJsonResponses,
  assertRouteOperationsRegistered,
  createRouteWithStubRuntime,
  passThroughRouteAuth,
  unauthorizedRouteAuth,
} from "../../../test/helpers/documents/routeFixtures";
import { createDocumentAttachmentsRoute } from "./attachments";

test("document attachments route registers from its shared operations", () => {
  const route = createRouteWithStubRuntime(
    createDocumentAttachmentsRoute,
    passThroughRouteAuth,
  );
  assertRouteOperationsRegistered(route, [
    listDocumentAttachmentsOperation,
    listRecoverableDocumentAttachmentsOperation,
    getRecoverableDocumentAttachmentDownloadOperation,
    getRecoverableDocumentAttachmentBytesOperation,
  ]);
});

test("document attachments route authenticates before boundary parsing", async () => {
  const route = createRouteWithStubRuntime(
    createDocumentAttachmentsRoute,
    unauthorizedRouteAuth,
  );
  await assertRouteJsonResponses(
    route,
    [
      "/documents/document-1/attachments",
      "/documents/document-1/attachments/recoverable",
      "/documents/document-1/attachments/recoverable/invalid/download",
      "/documents/document-1/attachments/recoverable/invalid/bytes",
    ].map((path) => ({
      expectedBody: { error: "Unauthorized" },
      expectedStatus: 401,
      method: "GET",
      path,
    })),
  );
});
