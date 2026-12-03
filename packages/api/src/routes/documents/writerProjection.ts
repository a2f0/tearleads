import {
  operationRoutePath,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type { QueryDocumentWriterProjectionsWireResponse } from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { queryDocumentWriterProjections } from "../../services/documents/writerProjection";
import {
  PrincipalHistoryContinuation,
  PrincipalPolicyError,
} from "../../services/principals/shared";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";

interface DocumentWriterProjectionRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function createDocumentWriterProjectionRoute({
  requireAuth,
  runtime,
}: DocumentWriterProjectionRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    queryDocumentWriterProjectionsOperation.method,
    operationRoutePath(queryDocumentWriterProjectionsOperation),
    requireAuth,
    jsonRequestValidator(queryDocumentWriterProjectionsOperation.body),
    async (c) => {
      const session = c.get("session");
      c.header("Cache-Control", "no-store");
      try {
        return c.json<QueryDocumentWriterProjectionsWireResponse>(
          await queryDocumentWriterProjections(runtime, {
            ...c.req.valid("json"),
            userId: session.userId,
          }),
        );
      } catch (error) {
        if (error instanceof PrincipalHistoryContinuation) {
          return c.json(
            {
              code: error.code,
              committed: false,
              progressToken: error.progressToken,
            },
            202,
          );
        }
        if (error instanceof PrincipalPolicyError && error.status !== 500) {
          return c.json(
            { error: error.message },
            error.status === 404 ? 409 : error.status,
          );
        }
        throw error;
      }
    },
  );

  return route;
}
