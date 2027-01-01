import { reciteContainerOperation } from "@tearleads/validators/operation";
import type { ContainerReciteResponse } from "@tearleads/validators/response";
import { reciteContainer } from "../../services/containers/mutations";
import { publishContainerMutationCreated } from "./mutationEvents";
import {
  type ContainerCommandRouteDeps,
  createContainerCommandRoute,
} from "./routeHelpers";

export function createContainerReciteRoute(deps: ContainerCommandRouteDeps) {
  return createContainerCommandRoute<
    Parameters<typeof reciteContainer>[1]["request"],
    ContainerReciteResponse
  >({
    deps,
    async execute({ containerId, request, session }) {
      const { ancestorIds, response } = await reciteContainer(deps.runtime, {
        expectedContainerId: containerId,
        fingerprint: session.fingerprint,
        request,
        userId: session.userId,
      });
      await publishContainerMutationCreated({
        ancestorIds,
        expectedEventType: "container.recite",
        origin: { sessionId: session.id, userId: session.userId },
        publish: deps.publish,
        request,
        response,
      });
      return {
        proofTarget: {
          priorityManifestHashes: [response.manifestHead.manifestHash],
        },
        response,
      };
    },
    operation: reciteContainerOperation,
  });
}
