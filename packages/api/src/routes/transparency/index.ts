import {
  getTransparencyCheckpointOperation,
  getTransparencyConsistencyProofOperation,
  getTransparencyInclusionProofOperation,
  getTransparencyTileOperation,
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
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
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

function registerPublicProofRoutes(
  router: Hono<SessionEnv>,
  runtime: ApiServiceRuntime,
): void {
  router.on(
    getTransparencyCheckpointOperation.method,
    operationRoutePath(getTransparencyCheckpointOperation),
    pathParamsValidator(getTransparencyCheckpointOperation.params),
    async (c) => {
      const { logId } = c.req.valid("param");
      try {
        return c.json<TransparencyLogCheckpointResponse>(
          await getTransparencyCheckpoint(runtime, logId),
        );
      } catch (error) {
        return respondToStatusError(c, error, TransparencyLogError);
      }
    },
  );

  router.on(
    getTransparencyTileOperation.method,
    operationRoutePath(getTransparencyTileOperation),
    pathParamsValidator(getTransparencyTileOperation.params),
    queryParamsValidator(getTransparencyTileOperation.query),
    async (c) => {
      const { logId, tileIndex, tileLevel } = c.req.valid("param");
      const { width } = c.req.valid("query");
      try {
        return c.json<TransparencyTileResponse>(
          await getTransparencyTile(runtime, {
            logId,
            tileIndex: Number(tileIndex),
            tileLevel: Number(tileLevel),
            width: width === undefined ? undefined : Number(width),
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, TransparencyLogError);
      }
    },
  );

  router.on(
    getTransparencyInclusionProofOperation.method,
    operationRoutePath(getTransparencyInclusionProofOperation),
    pathParamsValidator(getTransparencyInclusionProofOperation.params),
    queryParamsValidator(getTransparencyInclusionProofOperation.query),
    async (c) => {
      const { logId } = c.req.valid("param");
      const { leafHash, leafIndex, treeSize } = c.req.valid("query");
      try {
        return c.json<TransparencyInclusionProofResponse>(
          await getTransparencyInclusionProof(runtime, {
            leafHash,
            leafIndex: leafIndex === undefined ? undefined : Number(leafIndex),
            logId,
            treeSize: Number(treeSize),
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, TransparencyLogError);
      }
    },
  );

  router.on(
    getTransparencyConsistencyProofOperation.method,
    operationRoutePath(getTransparencyConsistencyProofOperation),
    pathParamsValidator(getTransparencyConsistencyProofOperation.params),
    queryParamsValidator(getTransparencyConsistencyProofOperation.query),
    async (c) => {
      const { logId } = c.req.valid("param");
      const { first, second } = c.req.valid("query");
      try {
        return c.json<TransparencyConsistencyProofResponse>(
          await getTransparencyConsistencyProof(runtime, {
            first: Number(first),
            logId,
            second: Number(second),
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, TransparencyLogError);
      }
    },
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
    async (c) => {
      const { logId } = c.req.valid("param");
      const { limit, start } = c.req.valid("query");
      const session = c.get("session");
      try {
        return c.json<TransparencyMonitorEntriesResponse>(
          await listTransparencyEntries(runtime, {
            callerUserId: session.userId,
            limit: limit === undefined ? undefined : Number(limit),
            logId,
            start: start === undefined ? undefined : Number(start),
          }),
        );
      } catch (error) {
        return respondToStatusError(c, error, TransparencyLogError);
      }
    },
  );
}

export function createTransparencyRouter(deps: TransparencyRouterDeps) {
  const router = new Hono<SessionEnv>();
  registerPublicProofRoutes(router, deps.runtime);
  registerMonitorEntriesRoute(router, deps);
  return router;
}
