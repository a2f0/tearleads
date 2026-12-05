import {
  getDocumentDekLogOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  type DocumentDekLogResponse,
} from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  DocumentWriterProjectionError,
  getDocumentDekLog,
} from "../../services/documents/dekLog";
import type { ApiServiceRuntime } from "../../services/runtime";
import { isCanonicalLowercaseUuid } from "../../utils/postgresSql";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";

interface DocumentDekLogRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function createDocumentDekLogRoute({
  requireAuth,
  runtime,
}: DocumentDekLogRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    getDocumentDekLogOperation.method,
    operationRoutePath(getDocumentDekLogOperation),
    requireAuth,
    pathParamsValidator(
      getDocumentDekLogOperation.params,
      "Invalid documentId",
    ),
    queryParamsValidator(getDocumentDekLogOperation.query),
    async (c) => {
      const { documentId } = c.req.valid("param");
      if (!isCanonicalLowercaseUuid(documentId)) {
        return c.json({ error: "Invalid documentId" }, 400);
      }
      const session = c.get("session");
      const { afterKeyEpoch, keyringForEpoch } = c.req.valid("query");

      try {
        return c.json<DocumentDekLogResponse>(
          await getDocumentDekLog(runtime, {
            afterKeyEpoch: Number(afterKeyEpoch ?? 0),
            documentId,
            keyringForEpoch: Number(keyringForEpoch ?? 0),
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, DocumentWriterProjectionError, {
          code: DOCUMENT_NOT_FOUND_ERROR_CODE,
          status: 404,
        });
      }
    },
  );

  return route;
}
