import { getDocumentDekLogOperation } from "@tearleads/validators/operation";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  type DocumentDekLogResponse,
} from "@tearleads/validators/response";
import { Hono, type MiddlewareHandler } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  DocumentWriterProjectionError,
  getDocumentDekLog,
} from "../../services/documents/dekLog";
import type { ApiServiceRuntime } from "../../services/runtime";
import { queryParamsValidator } from "../../validators/queryParams";
import {
  respondToDocumentReadError,
  withValidDocumentId,
} from "./mutationErrorResponses";
import { registerDocumentParamQueryRoute } from "./registerDocumentRoute";

interface DocumentDekLogRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function createDocumentDekLogRoute({
  requireAuth,
  runtime,
}: DocumentDekLogRouteDeps) {
  const route = new Hono<SessionEnv>();

  registerDocumentParamQueryRoute(
    route,
    requireAuth,
    getDocumentDekLogOperation,
    queryParamsValidator(getDocumentDekLogOperation.query),
    (c, { documentId, knownCheckpoints, query }) =>
      withValidDocumentId(c, documentId, async (session) => {
        try {
          return c.json<DocumentDekLogResponse>(
            await getDocumentDekLog(runtime, {
              afterKeyEpoch: Number(query.afterKeyEpoch ?? 0),
              documentId,
              keyringForEpoch: Number(query.keyringForEpoch ?? 0),
              knownCheckpoints,
              userId: session.userId,
            }),
          );
        } catch (error) {
          return respondToDocumentReadError(
            c,
            error,
            DocumentWriterProjectionError,
            {
              code: DOCUMENT_NOT_FOUND_ERROR_CODE,
              status: 404,
            },
          );
        }
      }),
    "Invalid documentId",
  );

  return route;
}
