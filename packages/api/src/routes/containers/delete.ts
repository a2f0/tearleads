import {
  deleteContainerOperation,
  operationRoutePath,
  signedDeleteContainerOperation,
} from "@tearleads/validators/operation";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  type ContainerDeleteResponse,
} from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  DeleteContainerError,
  type DeleteContainerOutcome,
  deleteContainer,
  deleteSignedContainer,
} from "../../services/containers/deleteContainer";
import { ContainerMutationError } from "../../services/containers/mutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { respondToStatusError } from "../errorResponse";

interface ContainerDeleteRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

async function respondToDeletion(
  c: Context<SessionEnv>,
  publish: ContainerDeleteRouteDeps["publish"],
  deletion: Promise<DeleteContainerOutcome>,
): Promise<Response> {
  try {
    const { ancestorIds, parentId, response } = await deletion;
    const { containerId } = response;
    const session = c.get("session");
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
        origin: { sessionId: session.id, userId: session.userId },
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
}

export function createContainerDeleteRoute({
  publish,
  requireAuth,
  runtime,
}: ContainerDeleteRouteDeps) {
  const route = new Hono<SessionEnv>();
  route.on(
    signedDeleteContainerOperation.method,
    operationRoutePath(signedDeleteContainerOperation),
    requireAuth,
    jsonRequestValidator(signedDeleteContainerOperation.body),
    pathParamsValidator(signedDeleteContainerOperation.params),
    (c) => {
      const { containerId } = c.req.valid("param");
      const { fingerprint, userId } = c.get("session");
      const request = c.req.valid("json");
      const input = { containerId, fingerprint, request, userId };
      return respondToDeletion(
        c,
        publish,
        deleteSignedContainer(runtime, input),
      );
    },
  );
  route.on(
    deleteContainerOperation.method,
    operationRoutePath(deleteContainerOperation),
    requireAuth,
    pathParamsValidator(deleteContainerOperation.params),
    queryParamsValidator(deleteContainerOperation.query),
    (c) => {
      const { containerId } = c.req.valid("param");
      const { requiredAncestorId } = c.req.valid("query");
      const input = {
        containerId,
        requiredAncestorId,
        userId: c.get("session").userId,
      };
      return respondToDeletion(c, publish, deleteContainer(runtime, input));
    },
  );
  return route;
}
