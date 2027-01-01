import { deleteContainerOperation } from "@tearleads/validators/operation";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  type ContainerDeleteResponse,
} from "@tearleads/validators/response";
import {
  DeleteContainerError,
  deleteContainer,
} from "../../services/containers/deleteContainer";
import { respondToStatusError } from "../errorResponse";
import {
  type ContainerCommandRouteDeps,
  createContainerCommandRoute,
  tryRespondToContainerMutationError,
} from "./routeHelpers";

export function createContainerDeleteRoute(deps: ContainerCommandRouteDeps) {
  const { publish, runtime } = deps;
  return createContainerCommandRoute<
    Parameters<typeof deleteContainer>[1]["request"],
    ContainerDeleteResponse
  >({
    deps,
    async execute({ containerId, request, session }) {
      const { fingerprint, userId } = session;
      const { ancestorIds, parentId, response, transparencyLeaves } =
        await deleteContainer(runtime, {
          containerId,
          fingerprint,
          request,
          userId,
        });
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
      return {
        proofTarget: { purgeLeaves: transparencyLeaves },
        response,
      };
    },
    onError(c, error) {
      return (
        tryRespondToContainerMutationError(c, error) ??
        respondToStatusError(c, error, DeleteContainerError, {
          code: CONTAINER_NOT_FOUND_ERROR_CODE,
          status: 404,
        })
      );
    },
    operation: deleteContainerOperation,
  });
}
