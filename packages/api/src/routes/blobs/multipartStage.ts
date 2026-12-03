import {
  getMultipartBlobStageOperation,
  initiateMultipartBlobStageOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  InitiateMultipartBlobStageResponse,
  MultipartBlobStageStatusResponse,
} from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  getMultipartBlobStage,
  initiateMultipartBlobStage,
  MultipartBlobStageError,
} from "../../services/blobs/multipartStage";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { respondToStatusError } from "../errorResponse";

interface MultipartBlobStageRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

function registerInitiateRoute(
  route: Hono<SessionEnv>,
  { requireAuth, runtime }: MultipartBlobStageRouteDeps,
): void {
  route.on(
    initiateMultipartBlobStageOperation.method,
    operationRoutePath(initiateMultipartBlobStageOperation),
    requireAuth,
    jsonRequestValidator(initiateMultipartBlobStageOperation.body),
    async (c) => {
      const session = c.get("session");

      try {
        return c.json<InitiateMultipartBlobStageResponse>(
          await initiateMultipartBlobStage(runtime, {
            ...c.req.valid("json"),
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, MultipartBlobStageError);
      }
    },
  );
}

function registerStatusRoute(
  route: Hono<SessionEnv>,
  { requireAuth, runtime }: MultipartBlobStageRouteDeps,
): void {
  route.on(
    getMultipartBlobStageOperation.method,
    operationRoutePath(getMultipartBlobStageOperation),
    requireAuth,
    pathParamsValidator(getMultipartBlobStageOperation.params),
    async (c) => {
      const session = c.get("session");
      const { stageId } = c.req.valid("param");

      try {
        return c.json<MultipartBlobStageStatusResponse>(
          await getMultipartBlobStage(runtime, {
            stageId,
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToStatusError(
          c,
          error,
          MultipartBlobStageError,
          error instanceof MultipartBlobStageError && error.code !== undefined
            ? { code: error.code, status: error.status }
            : undefined,
        );
      }
    },
  );
}

export function createMultipartBlobStageRoute(
  deps: MultipartBlobStageRouteDeps,
) {
  const route = new Hono<SessionEnv>();

  registerInitiateRoute(route, deps);
  registerStatusRoute(route, deps);

  return route;
}
