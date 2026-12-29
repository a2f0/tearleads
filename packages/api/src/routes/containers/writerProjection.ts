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
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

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
    headersValidator(queryContainerWriterProjectionsOperation.headers),
    jsonRequestValidator(queryContainerWriterProjectionsOperation.body),
    async (c) => {
      const session = c.get("session");
      c.header("Cache-Control", "no-store");
      try {
        return c.json<QueryContainerWriterProjectionsWireResponse>(
          await queryContainerWriterProjections(runtime, {
            ...c.req.valid("json"),
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            userId: session.userId,
          }),
        );
      } catch (error) {
        const proofResponse = respondToTransparencyProofError(c, error);
        if (proofResponse) return proofResponse;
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
        if (error instanceof PrincipalPolicyError && error.status === 503) {
          return c.json({ error: error.message }, 503);
        }
        throw error;
      }
    },
  );

  return route;
}
