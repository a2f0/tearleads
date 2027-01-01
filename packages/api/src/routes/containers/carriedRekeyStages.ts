import {
  abandonCarriedRekeyStageOperation,
  createCarriedRekeyStageOperation,
  getCarriedRekeyStageOperation,
  type HttpOperation,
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
import type { SafeParseSchema } from "../../validators/schema";

interface CarriedRekeyStagesRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

async function runCarriedRekeyStage(
  c: Context<SessionEnv>,
  execute: (userId: string) => Promise<Response>,
): Promise<Response> {
  try {
    return await execute(c.get("session").userId);
  } catch (error) {
    if (error instanceof CarriedRekeyStageError) {
      return c.json(error.body, error.status);
    }
    throw error;
  }
}

export function createCarriedRekeyStagesRoute({
  requireAuth,
  runtime,
}: CarriedRekeyStagesRouteDeps) {
  const route = new Hono<SessionEnv>();

  const registerStageIdRoute = (
    operation: Pick<HttpOperation, "method" | "path"> & {
      readonly params: SafeParseSchema<{ readonly stageId: string }>;
    },
    execute: (
      c: Context<SessionEnv>,
      input: { readonly stageId: string; readonly userId: string },
    ) => Promise<Response>,
  ) => {
    route.on(
      operation.method,
      operationRoutePath(operation),
      requireAuth,
      pathParamsValidator(operation.params),
      (c) =>
        runCarriedRekeyStage(c, (userId) =>
          execute(c, { stageId: c.req.valid("param").stageId, userId }),
        ),
    );
  };

  route.on(
    createCarriedRekeyStageOperation.method,
    operationRoutePath(createCarriedRekeyStageOperation),
    requireAuth,
    jsonRequestValidator(createCarriedRekeyStageOperation.body),
    (c) =>
      runCarriedRekeyStage(c, async (userId) =>
        c.json<CarriedRekeyStageStatusResponse>(
          await createCarriedRekeyStage(runtime, {
            request: c.req.valid("json"),
            userId,
          }),
          201,
        ),
      ),
  );

  registerStageIdRoute(getCarriedRekeyStageOperation, async (c, input) => {
    c.header("Cache-Control", "private, no-store");
    return c.json<CarriedRekeyStageStatusResponse>(
      await getCarriedRekeyStage(runtime, input),
    );
  });

  route.on(
    uploadCarriedRekeyStageChunkOperation.method,
    operationRoutePath(uploadCarriedRekeyStageChunkOperation),
    requireAuth,
    pathParamsValidator(uploadCarriedRekeyStageChunkOperation.params),
    jsonRequestValidator(uploadCarriedRekeyStageChunkOperation.body),
    (c) =>
      runCarriedRekeyStage(c, async (userId) =>
        c.json<CarriedRekeyStageStatusResponse>(
          await uploadCarriedRekeyStageChunk(runtime, {
            request: c.req.valid("json"),
            stageId: c.req.valid("param").stageId,
            userId,
          }),
        ),
      ),
  );

  registerStageIdRoute(abandonCarriedRekeyStageOperation, async (c, input) => {
    await abandonCarriedRekeyStage(runtime, input);
    return c.body(null, 204);
  });

  return route;
}
