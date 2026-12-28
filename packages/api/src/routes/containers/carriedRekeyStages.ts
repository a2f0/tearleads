import {
  abandonCarriedRekeyStageOperation,
  createCarriedRekeyStageOperation,
  getCarriedRekeyStageOperation,
  operationRoutePath,
  uploadCarriedRekeyStageChunkOperation,
} from "@tearleads/validators/operation";
import type { CarriedRekeyStageStatusResponse } from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  abandonCarriedRekeyStage,
  CarriedRekeyStageError,
  createCarriedRekeyStage,
  getCarriedRekeyStage,
  uploadCarriedRekeyStageChunk,
} from "../../services/containers/carriedRekeyStages";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";

interface CarriedRekeyStagesRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

function respondToCarriedRekeyStageError(c: Context, error: unknown): Response {
  if (error instanceof CarriedRekeyStageError) {
    return c.json(error.body, error.status);
  }
  throw error;
}

export function createCarriedRekeyStagesRoute({
  requireAuth,
  runtime,
}: CarriedRekeyStagesRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    createCarriedRekeyStageOperation.method,
    operationRoutePath(createCarriedRekeyStageOperation),
    requireAuth,
    jsonRequestValidator(createCarriedRekeyStageOperation.body),
    async (c) => {
      const session = c.get("session");
      try {
        const status = await createCarriedRekeyStage(runtime, {
          request: c.req.valid("json"),
          userId: session.userId,
        });
        return c.json<CarriedRekeyStageStatusResponse>(status, 201);
      } catch (error) {
        return respondToCarriedRekeyStageError(c, error);
      }
    },
  );

  route.on(
    getCarriedRekeyStageOperation.method,
    operationRoutePath(getCarriedRekeyStageOperation),
    requireAuth,
    pathParamsValidator(getCarriedRekeyStageOperation.params),
    async (c) => {
      const session = c.get("session");
      const { stageId } = c.req.valid("param");
      try {
        c.header("Cache-Control", "private, no-store");
        return c.json<CarriedRekeyStageStatusResponse>(
          await getCarriedRekeyStage(runtime, {
            stageId,
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToCarriedRekeyStageError(c, error);
      }
    },
  );

  route.on(
    uploadCarriedRekeyStageChunkOperation.method,
    operationRoutePath(uploadCarriedRekeyStageChunkOperation),
    requireAuth,
    pathParamsValidator(uploadCarriedRekeyStageChunkOperation.params),
    jsonRequestValidator(uploadCarriedRekeyStageChunkOperation.body),
    async (c) => {
      const session = c.get("session");
      const { stageId } = c.req.valid("param");
      try {
        return c.json<CarriedRekeyStageStatusResponse>(
          await uploadCarriedRekeyStageChunk(runtime, {
            request: c.req.valid("json"),
            stageId,
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToCarriedRekeyStageError(c, error);
      }
    },
  );

  route.on(
    abandonCarriedRekeyStageOperation.method,
    operationRoutePath(abandonCarriedRekeyStageOperation),
    requireAuth,
    pathParamsValidator(abandonCarriedRekeyStageOperation.params),
    async (c) => {
      const session = c.get("session");
      const { stageId } = c.req.valid("param");
      try {
        await abandonCarriedRekeyStage(runtime, {
          stageId,
          userId: session.userId,
        });
        return c.body(null, 204);
      } catch (error) {
        return respondToCarriedRekeyStageError(c, error);
      }
    },
  );

  return route;
}
