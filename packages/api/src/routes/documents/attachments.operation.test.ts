import { test } from "bun:test";
import {
  getRecoverableDocumentAttachmentBytesOperation,
  getRecoverableDocumentAttachmentDownloadOperation,
  listDocumentAttachmentsOperation,
  listRecoverableDocumentAttachmentsOperation,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import {
  assertRouteJsonResponses,
  assertRouteOperationsRegistered,
} from "../../../test/helpers/documents/routeFixtures";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import { createDocumentAttachmentsRoute } from "./attachments";

function createRoute(requireAuth: MiddlewareHandler<SessionEnv>) {
  return createDocumentAttachmentsRoute({
    requireAuth,
    runtime: {} as ApiServiceRuntime,
  });
}

test("document attachments route registers from its shared operations", () => {
  const route = createRoute((_c, next) => next());
  assertRouteOperationsRegistered(route, [
    listDocumentAttachmentsOperation,
    listRecoverableDocumentAttachmentsOperation,
    getRecoverableDocumentAttachmentDownloadOperation,
    getRecoverableDocumentAttachmentBytesOperation,
  ]);
});

test("document attachments route authenticates before boundary parsing", async () => {
  const route = createRoute(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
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
