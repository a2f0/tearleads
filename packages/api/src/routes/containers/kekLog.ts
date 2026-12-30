import {
  getContainerKekLogOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { ContainerKekLogResponse } from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { getContainerKekLog } from "../../services/containers/kekLog";
import { ContainerWriterProjectionError } from "../../services/containers/writerProjection";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

interface ContainerKekLogRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function createContainerKekLogRoute({
  requireAuth,
  runtime,
}: ContainerKekLogRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    getContainerKekLogOperation.method,
    operationRoutePath(getContainerKekLogOperation),
    requireAuth,
    headersValidator(getContainerKekLogOperation.headers),
    pathParamsValidator(getContainerKekLogOperation.params),
    queryParamsValidator(getContainerKekLogOperation.query),
    async (c) => {
      const session = c.get("session");
      const { containerId } = c.req.valid("param");
      const { afterKeyEpoch, keyringForEpoch } = c.req.valid("query");

      try {
        return c.json<ContainerKekLogResponse>(
          await getContainerKekLog(runtime, {
            afterKeyEpoch: Number(afterKeyEpoch ?? 0),
            containerId,
            keyringForEpoch: Number(keyringForEpoch ?? 0),
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            userId: session.userId,
          }),
        );
      } catch (error) {
        const proofResponse = respondToTransparencyProofError(c, error);
        if (proofResponse) return proofResponse;
        return respondToStatusError(c, error, ContainerWriterProjectionError);
      }
    },
  );

  return route;
}
