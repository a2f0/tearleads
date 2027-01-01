import {
  getTransparencyCheckpointOperation,
  getTransparencyConsistencyProofOperation,
  getTransparencyInclusionProofOperation,
  getTransparencyTileOperation,
  type HttpOperation,
  listTransparencyEntriesOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  TransparencyConsistencyProofResponse,
  TransparencyInclusionProofResponse,
  TransparencyLogCheckpointResponse,
  TransparencyMonitorEntriesResponse,
  TransparencyTileResponse,
} from "@tearleads/validators/response";
import {
  type Context,
  Hono,
  type MiddlewareHandler,
  type TypedResponse,
} from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { ApiServiceRuntime } from "../../services/runtime";
import {
  getTransparencyCheckpoint,
  getTransparencyConsistencyProof,
  getTransparencyInclusionProof,
  getTransparencyTile,
  listTransparencyEntries,
  TransparencyLogError,
} from "../../services/transparency/readLog";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";

interface TransparencyRouterDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

interface TransparencyRouteOperation extends Pick<HttpOperation, "path"> {
  readonly method: "GET";
}

type TransparencyValidatedMiddleware<TOut extends Record<string, unknown>> =
  MiddlewareHandler<
    SessionEnv,
    string,
    { out: TOut },
    Response | TypedResponse
  >;

function optionalNumber(
  value: number | string | undefined,
): number | undefined {
  return value === undefined ? undefined : Number(value);
}

async function respondTransparencyJson<T extends object>(
  c: Context<SessionEnv>,
  load: () => Promise<T>,
): Promise<Response> {
  try {
    return c.json<T>(await load());
  } catch (error) {
    return respondToStatusError(c, error, TransparencyLogError);
  }
}

function registerPublicQueryRoute<TParams, TQuery, TResponse extends object>(
  router: Hono<SessionEnv>,
  operation: TransparencyRouteOperation,
  paramsValidator: TransparencyValidatedMiddleware<{ param: TParams }>,
  queryValidator: TransparencyValidatedMiddleware<{ query: TQuery }>,
  load: (params: TParams, query: TQuery) => Promise<TResponse>,
): void {
  router.on(
    operation.method,
    operationRoutePath(operation),
    paramsValidator,
    queryValidator,
    (c) =>
      respondTransparencyJson<TResponse>(c, () =>
        load(c.req.valid("param"), c.req.valid("query")),
      ),
  );
}

function registerPublicProofRoutes(
  router: Hono<SessionEnv>,
  runtime: ApiServiceRuntime,
): void {
  router.on(
    getTransparencyCheckpointOperation.method,
    operationRoutePath(getTransparencyCheckpointOperation),
    pathParamsValidator(getTransparencyCheckpointOperation.params),
    (c) =>
      respondTransparencyJson<TransparencyLogCheckpointResponse>(c, () =>
        getTransparencyCheckpoint(runtime, c.req.valid("param").logId),
      ),
  );

  registerPublicQueryRoute(
    router,
    getTransparencyTileOperation,
    pathParamsValidator(getTransparencyTileOperation.params),
    queryParamsValidator(getTransparencyTileOperation.query),
    (
      { logId, tileIndex, tileLevel },
      { width },
    ): Promise<TransparencyTileResponse> =>
      getTransparencyTile(runtime, {
        logId,
        tileIndex: Number(tileIndex),
        tileLevel: Number(tileLevel),
        width: optionalNumber(width),
      }),
  );

  registerPublicQueryRoute(
    router,
    getTransparencyInclusionProofOperation,
    pathParamsValidator(getTransparencyInclusionProofOperation.params),
    queryParamsValidator(getTransparencyInclusionProofOperation.query),
    (
      { logId },
      { leafHash, leafIndex, treeSize },
    ): Promise<TransparencyInclusionProofResponse> =>
      getTransparencyInclusionProof(runtime, {
        leafHash,
        leafIndex: optionalNumber(leafIndex),
        logId,
        treeSize: Number(treeSize),
      }),
  );

  registerPublicQueryRoute(
    router,
    getTransparencyConsistencyProofOperation,
    pathParamsValidator(getTransparencyConsistencyProofOperation.params),
    queryParamsValidator(getTransparencyConsistencyProofOperation.query),
    (
      { logId },
      { first, second },
    ): Promise<TransparencyConsistencyProofResponse> =>
      getTransparencyConsistencyProof(runtime, {
        first: Number(first),
        logId,
        second: Number(second),
      }),
  );
}

function registerMonitorEntriesRoute(
  router: Hono<SessionEnv>,
  { requireAuth, runtime }: TransparencyRouterDeps,
): void {
  router.on(
    listTransparencyEntriesOperation.method,
    operationRoutePath(listTransparencyEntriesOperation),
    requireAuth,
    pathParamsValidator(listTransparencyEntriesOperation.params),
    queryParamsValidator(listTransparencyEntriesOperation.query),
    (c) => {
      const { logId } = c.req.valid("param");
      const { limit, start } = c.req.valid("query");
      const callerUserId = c.get("session").userId;
      return respondTransparencyJson<TransparencyMonitorEntriesResponse>(
        c,
        () =>
          listTransparencyEntries(runtime, {
            callerUserId,
            limit: optionalNumber(limit),
            logId,
            start: optionalNumber(start),
          }),
      );
    },
  );
}

export function createTransparencyRouter(deps: TransparencyRouterDeps) {
  const router = new Hono<SessionEnv>();
  registerPublicProofRoutes(router, deps.runtime);
  registerMonitorEntriesRoute(router, deps);
  return router;
}
