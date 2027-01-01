import {
  getMultipartBlobStageOperation,
  initiateMultipartBlobStageOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  InitiateMultipartBlobStageResponse,
  MultipartBlobStageStatusResponse,
} from "@tearleads/validators/response";
import { type Context, Hono, type MiddlewareHandler } from "hono";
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

async function respondMultipartStageJson<T extends object>(
  c: Context<SessionEnv>,
  load: (userId: string) => Promise<T>,
  mapError: (c: Context<SessionEnv>, error: unknown) => Response,
): Promise<Response> {
  try {
    return c.json<T>(await load(c.get("session").userId));
  } catch (error) {
    return mapError(c, error);
  }
}

export function createMultipartBlobStageRoute({
  requireAuth,
  runtime,
}: MultipartBlobStageRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    initiateMultipartBlobStageOperation.method,
    operationRoutePath(initiateMultipartBlobStageOperation),
    requireAuth,
    jsonRequestValidator(initiateMultipartBlobStageOperation.body),
    (c) =>
      respondMultipartStageJson<InitiateMultipartBlobStageResponse>(
        c,
        (userId) =>
          initiateMultipartBlobStage(runtime, {
            ...c.req.valid("json"),
            userId,
          }),
        (ctx, error) =>
          respondToStatusError(ctx, error, MultipartBlobStageError),
      ),
  );

  route.on(
    getMultipartBlobStageOperation.method,
    operationRoutePath(getMultipartBlobStageOperation),
    requireAuth,
    pathParamsValidator(getMultipartBlobStageOperation.params),
    (c) =>
      respondMultipartStageJson<MultipartBlobStageStatusResponse>(
        c,
        (userId) =>
          getMultipartBlobStage(runtime, {
            stageId: c.req.valid("param").stageId,
            userId,
          }),
        (ctx, error) =>
          respondToStatusError(
            ctx,
            error,
            MultipartBlobStageError,
            error instanceof MultipartBlobStageError && error.code !== undefined
              ? { code: error.code, status: error.status }
              : undefined,
          ),
      ),
  );

  return route;
}
