import {
  deleteContainerOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  type ContainerDeleteResponse,
} from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  DeleteContainerError,
  deleteContainer,
} from "../../services/containers/deleteContainer";
import { ContainerMutationError } from "../../services/containers/mutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { respondToStatusError } from "../errorResponse";

interface ContainerDeleteRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

export function createContainerDeleteRoute({
  publish,
  requireAuth,
  runtime,
}: ContainerDeleteRouteDeps) {
  const route = new Hono<SessionEnv>();
  route.on(
    deleteContainerOperation.method,
    operationRoutePath(deleteContainerOperation),
    requireAuth,
    jsonRequestValidator(deleteContainerOperation.body),
    pathParamsValidator(deleteContainerOperation.params),
    async (c) => {
      const { containerId } = c.req.valid("param");
      const session = c.get("session");
      const { fingerprint, userId } = session;
      try {
        const { ancestorIds, parentId, response } = await deleteContainer(
          runtime,
          { containerId, fingerprint, request: c.req.valid("json"), userId },
        );
        // The container is gone; evict any socket holding it directly, then
        // notify sockets covering its parent via an ancestor root so they
        // refresh the parent's child listing. Best-effort: the delete is
        // already committed, so a publish failure must not turn it into a 500.
        try {
          await publish({ type: "access_changed", containerId });
          await publish({
            type: "container_deleted",
            ancestorIds: [...ancestorIds],
            containerId,
            origin: { sessionId: session.id, userId },
            parentId,
          });
        } catch (publishError) {
          console.error(
            "Failed to publish container delete notification:",
            publishError,
          );
        }
        return c.json<ContainerDeleteResponse>(response);
      } catch (error) {
        if (error instanceof ContainerMutationError) {
          return c.json(error.body ?? { error: error.message }, error.status);
        }
        return respondToStatusError(c, error, DeleteContainerError, {
          code: CONTAINER_NOT_FOUND_ERROR_CODE,
          status: 404,
        });
      }
    },
  );
  return route;
}
