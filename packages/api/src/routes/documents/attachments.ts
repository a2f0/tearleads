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
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { buildBlobBytesHeaders, respondToGetBlobError } from "../blobs/getBlob";
import { respondToDocumentReadError } from "./mutationErrorResponses";
import {
  registerDocumentParamQueryRoute,
  registerDocumentParamRoute,
} from "./registerDocumentRoute";

interface DocumentAttachmentsRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

async function respondDocumentAttachmentsJson<T extends object>(
  c: Context<SessionEnv>,
  load: (userId: string) => Promise<T>,
): Promise<Response> {
  try {
    return c.json<T>(await load(c.get("session").userId));
  } catch (error) {
    return respondToDocumentReadError(c, error, ListDocumentAttachmentsError);
  }
}

function registerRecoverableListRoute(
  route: Hono<SessionEnv>,
  { requireAuth, runtime }: DocumentAttachmentsRouteDeps,
) {
  registerDocumentParamQueryRoute(
    route,
    requireAuth,
    listRecoverableDocumentAttachmentsOperation,
    queryParamsValidator(
      listRecoverableDocumentAttachmentsOperation.query,
      "Invalid query",
    ),
    (c, { documentId, knownCheckpoints, query }) =>
      respondDocumentAttachmentsJson<ListRecoverableDocumentAttachmentsResponse>(
        c,
        (userId) =>
          listRecoverableDocumentAttachments(runtime, {
            afterBindingId: query.afterBindingId,
            beforeDetachedAt: query.beforeDetachedAt,
            documentId,
            knownCheckpoints,
            limit: query.limit === undefined ? undefined : Number(query.limit),
            slotId: query.slotId,
            userId,
          }),
      ),
    "Invalid documentId",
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

  registerDocumentParamRoute(
    route,
    requireAuth,
    listDocumentAttachmentsOperation,
    (c, { documentId, knownCheckpoints }) =>
      respondDocumentAttachmentsJson<ListDocumentAttachmentsResponse>(
        c,
        (userId) =>
          listDocumentAttachments(runtime, {
            documentId,
            knownCheckpoints,
            userId,
          }),
      ),
    "Invalid documentId",
  );

  registerRecoverableAttachmentRoutes(route, deps);
  return route;
}
