import {
  blobWireHeaderNames,
  getRecoverableDocumentAttachmentBytesOperation,
  getRecoverableDocumentAttachmentDownloadOperation,
  listDocumentAttachmentsOperation,
  listRecoverableDocumentAttachmentsOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  ListDocumentAttachmentsResponse,
  ListRecoverableDocumentAttachmentsResponse,
} from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  GetBlobError,
  getRecoverableDocumentAttachmentBytes,
  getRecoverableDocumentAttachmentDownload,
} from "../../services/blobs/getBlob";
import {
  ListDocumentAttachmentsError,
  listDocumentAttachments,
  listRecoverableDocumentAttachments,
} from "../../services/documents/listDocumentAttachments";
import type { ApiServiceRuntime } from "../../services/runtime";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";

interface DocumentAttachmentsRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

function recoverableBlobBytesHeaders(blob: {
  readonly blobId: string;
  readonly byteLength: number;
  readonly sha256: string;
}): HeadersInit {
  return {
    "Access-Control-Expose-Headers": [
      "Content-Length",
      blobWireHeaderNames.blobByteLength,
      blobWireHeaderNames.blobId,
      blobWireHeaderNames.blobSha256,
    ].join(", "),
    "Cache-Control": "no-store",
    "Content-Length": blob.byteLength.toString(),
    "Content-Type": "application/octet-stream",
    [blobWireHeaderNames.blobByteLength]: blob.byteLength.toString(),
    [blobWireHeaderNames.blobId]: blob.blobId,
    [blobWireHeaderNames.blobSha256]: blob.sha256,
  };
}

function registerRecoverableListRoute(
  route: Hono<SessionEnv>,
  { requireAuth, runtime }: DocumentAttachmentsRouteDeps,
) {
  route.on(
    listRecoverableDocumentAttachmentsOperation.method,
    operationRoutePath(listRecoverableDocumentAttachmentsOperation),
    requireAuth,
    pathParamsValidator(
      listRecoverableDocumentAttachmentsOperation.params,
      "Invalid documentId",
    ),
    queryParamsValidator(
      listRecoverableDocumentAttachmentsOperation.query,
      "Invalid query",
    ),
    async (c) => {
      const { documentId } = c.req.valid("param");
      const query = c.req.valid("query");
      try {
        return c.json<ListRecoverableDocumentAttachmentsResponse>(
          await listRecoverableDocumentAttachments(runtime, {
            afterBindingId: query.afterBindingId,
            beforeDetachedAt: query.beforeDetachedAt,
            documentId,
            limit: query.limit === undefined ? undefined : Number(query.limit),
            slotId: query.slotId,
            userId: c.get("session").userId,
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, ListDocumentAttachmentsError);
      }
    },
  );
}

function registerRecoverableAttachmentRoutes(
  route: Hono<SessionEnv>,
  deps: DocumentAttachmentsRouteDeps,
) {
  const { requireAuth, runtime } = deps;
  registerRecoverableListRoute(route, deps);

  route.on(
    getRecoverableDocumentAttachmentDownloadOperation.method,
    operationRoutePath(getRecoverableDocumentAttachmentDownloadOperation),
    requireAuth,
    pathParamsValidator(
      getRecoverableDocumentAttachmentDownloadOperation.params,
    ),
    async (c) => {
      c.header("Cache-Control", "no-store");
      const { blobId, documentId } = c.req.valid("param");
      try {
        return c.json(
          await getRecoverableDocumentAttachmentDownload(runtime, {
            blobId,
            documentId,
            userId: c.get("session").userId,
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, GetBlobError);
      }
    },
  );

  route.on(
    getRecoverableDocumentAttachmentBytesOperation.method,
    operationRoutePath(getRecoverableDocumentAttachmentBytesOperation),
    requireAuth,
    pathParamsValidator(getRecoverableDocumentAttachmentBytesOperation.params),
    async (c) => {
      const { blobId, documentId } = c.req.valid("param");
      try {
        const blob = await getRecoverableDocumentAttachmentBytes(runtime, {
          blobId,
          documentId,
          userId: c.get("session").userId,
        });
        return new Response(blob.encryptedBytes, {
          headers: recoverableBlobBytesHeaders(blob),
        });
      } catch (error) {
        return respondToStatusError(c, error, GetBlobError);
      }
    },
  );
}

export function createDocumentAttachmentsRoute(
  deps: DocumentAttachmentsRouteDeps,
) {
  const { requireAuth, runtime } = deps;
  const route = new Hono<SessionEnv>();

  route.on(
    listDocumentAttachmentsOperation.method,
    operationRoutePath(listDocumentAttachmentsOperation),
    requireAuth,
    pathParamsValidator(
      listDocumentAttachmentsOperation.params,
      "Invalid documentId",
    ),
    async (c) => {
      const { documentId } = c.req.valid("param");
      const session = c.get("session");

      try {
        return c.json<ListDocumentAttachmentsResponse>(
          await listDocumentAttachments(runtime, {
            documentId,
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, ListDocumentAttachmentsError);
      }
    },
  );

  registerRecoverableAttachmentRoutes(route, deps);
  return route;
}
