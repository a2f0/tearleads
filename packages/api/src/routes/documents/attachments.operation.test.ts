import { expect, test } from "bun:test";
import {
  getRecoverableDocumentAttachmentBytesOperation,
  getRecoverableDocumentAttachmentDownloadOperation,
  listDocumentAttachmentsOperation,
  listRecoverableDocumentAttachmentsOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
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

  for (const operation of [
    listDocumentAttachmentsOperation,
    listRecoverableDocumentAttachmentsOperation,
    getRecoverableDocumentAttachmentDownloadOperation,
    getRecoverableDocumentAttachmentBytesOperation,
  ]) {
    expect(route.routes).toContainEqual(
      expect.objectContaining({
        method: operation.method,
        path: operationRoutePath(operation),
      }),
    );
  }
});

test("document attachments route authenticates before boundary parsing", async () => {
  const route = createRoute(async (c) =>
    c.json({ error: "Unauthorized" }, 401),
  );
  for (const path of [
    "/documents/document-1/attachments",
    "/documents/document-1/attachments/recoverable",
    "/documents/document-1/attachments/recoverable/invalid/download",
    "/documents/document-1/attachments/recoverable/invalid/bytes",
  ]) {
    const response = await route.request(path, { method: "GET" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Unauthorized" });
  }
});
