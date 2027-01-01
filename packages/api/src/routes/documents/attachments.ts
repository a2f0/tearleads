import {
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
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  getRecoverableDocumentAttachmentBytes,
  getRecoverableDocumentAttachmentDownload,
} from "../../services/blobs/getBlob";
import {
  ListDocumentAttachmentsError,
  listDocumentAttachments,
  listRecoverableDocumentAttachments,
} from "../../services/documents/listDocumentAttachments";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { buildBlobBytesHeaders, respondToGetBlobError } from "../blobs/getBlob";
import { readKnownTransparencyCheckpoints } from "../transparency/checkpointHeader";
import { respondToDocumentReadError } from "./mutationErrorResponses";

interface DocumentAttachmentsRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

function registerRecoverableListRoute(
  route: Hono<SessionEnv>,
  { requireAuth, runtime }: DocumentAttachmentsRouteDeps,
) {
  route.on(
    listRecoverableDocumentAttachmentsOperation.method,
    operationRoutePath(listRecoverableDocumentAttachmentsOperation),
    requireAuth,
    headersValidator(listRecoverableDocumentAttachmentsOperation.headers),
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
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            limit: query.limit === undefined ? undefined : Number(query.limit),
            slotId: query.slotId,
            userId: c.get("session").userId,
          }),
        );
      } catch (error) {
        return respondToDocumentReadError(
          c,
          error,
          ListDocumentAttachmentsError,
        );
      }
    },
  );
}

interface RecoverableBlobRequest {
  readonly blobId: string;
  readonly documentId: string;
  readonly userId: string;
}

function registerRecoverableBlobOperation(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation:
    | typeof getRecoverableDocumentAttachmentDownloadOperation
    | typeof getRecoverableDocumentAttachmentBytesOperation,
  handle: (
    input: RecoverableBlobRequest,
    c: Context<SessionEnv>,
  ) => Promise<Response>,
) {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    pathParamsValidator(operation.params),
    async (c) => {
      const { blobId, documentId } = c.req.valid("param");
      try {
        return await handle(
          { blobId, documentId, userId: c.get("session").userId },
          c,
        );
      } catch (error) {
        return respondToGetBlobError(c, error);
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

  registerRecoverableBlobOperation(
    route,
    requireAuth,
    getRecoverableDocumentAttachmentDownloadOperation,
    async (input, c) => {
      c.header("Cache-Control", "no-store");
      return c.json(
        await getRecoverableDocumentAttachmentDownload(runtime, input),
      );
    },
  );

  registerRecoverableBlobOperation(
    route,
    requireAuth,
    getRecoverableDocumentAttachmentBytesOperation,
    async (input) => {
      const blob = await getRecoverableDocumentAttachmentBytes(runtime, input);
      return new Response(blob.encryptedBytes, {
        headers: buildBlobBytesHeaders(blob),
      });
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
    headersValidator(listDocumentAttachmentsOperation.headers),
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
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToDocumentReadError(
          c,
          error,
          ListDocumentAttachmentsError,
        );
      }
    },
  );

  registerRecoverableAttachmentRoutes(route, deps);
  return route;
}
