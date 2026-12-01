import {
  getContainerWriterProjectionOperation,
  operationRoutePath,
  queryContainerWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type {
  ContainerWriterProjectionWireResponse,
  QueryContainerWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  ContainerWriterProjectionError,
  getContainerWriterProjection,
  queryContainerWriterProjections,
} from "../../services/containers/writerProjection";
import {
  PrincipalHistoryContinuation,
  PrincipalPolicyError,
} from "../../services/principals/shared";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { respondToStatusError } from "../errorResponse";

interface ContainerWriterProjectionRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

/** Coded projection errors keep their code in the response body. */
function writerProjectionErrorBody(error: unknown) {
  return error instanceof ContainerWriterProjectionError &&
    error.code !== undefined
    ? {
        code: error.code,
        status: error.status,
      }
    : undefined;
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
        throw error;
      }
    },
  );

  route.on(
    getContainerWriterProjectionOperation.method,
    operationRoutePath(getContainerWriterProjectionOperation),
    requireAuth,
    pathParamsValidator(getContainerWriterProjectionOperation.params),
    headersValidator(getContainerWriterProjectionOperation.headers),
    async (c) => {
      const { containerId } = c.req.valid("param");
      const session = c.get("session");

      c.header("Cache-Control", "no-store");
      try {
        return c.json<ContainerWriterProjectionWireResponse>(
          await getContainerWriterProjection(runtime, {
            containerId,
            userId: session.userId,
            knownManifests: c.req.valid("header")["x-known-manifests"],
          }),
        );
      } catch (error) {
        if (error instanceof PrincipalHistoryContinuation)
          return c.json(
            {
              code: error.code,
              committed: false,
              progressToken: error.progressToken,
            },
            202,
          );
        if (error instanceof PrincipalPolicyError && error.status !== 500)
          // A missing principal dependency does not mean this object was deleted.
          return c.json(
            { error: error.message },
            error.status === 404 ? 409 : error.status,
          );
        return respondToStatusError(
          c,
          error,
          ContainerWriterProjectionError,
          writerProjectionErrorBody(error),
        );
      }
    },
  );

  return route;
}
