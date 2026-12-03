import {
  operationRoutePath,
  queryContainerWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type { QueryContainerWriterProjectionsWireResponse } from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { queryContainerWriterProjections } from "../../services/containers/writerProjection";
import {
  PrincipalHistoryContinuation,
  PrincipalPolicyError,
} from "../../services/principals/shared";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";

interface ContainerWriterProjectionRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function createContainerWriterProjectionRoute({
  requireAuth,
  runtime,
}: ContainerWriterProjectionRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    queryContainerWriterProjectionsOperation.method,
    operationRoutePath(queryContainerWriterProjectionsOperation),
    requireAuth,
    jsonRequestValidator(queryContainerWriterProjectionsOperation.body),
    async (c) => {
      const session = c.get("session");
      c.header("Cache-Control", "no-store");
      try {
        return c.json<QueryContainerWriterProjectionsWireResponse>(
          await queryContainerWriterProjections(runtime, {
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
