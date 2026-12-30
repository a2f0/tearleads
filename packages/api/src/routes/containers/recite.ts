import {
  operationRoutePath,
  reciteContainerOperation,
} from "@tearleads/validators/operation";
import type { ContainerReciteResponse } from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  ContainerMutationError,
  reciteContainer,
} from "../../services/containers/mutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { resolveContainerManifestTransparencyProof } from "../../services/transparency/objectProofAttachment";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";
import { publishContainerMutationCreated } from "./mutationEvents";

export function createContainerReciteRoute(input: {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}) {
  const route = new Hono<SessionEnv>();
  const operation = reciteContainerOperation;
  route.on(
    operation.method,
    operationRoutePath(operation),
    input.requireAuth,
    headersValidator(operation.headers),
    jsonRequestValidator(operation.body),
    pathParamsValidator(operation.params),
    async (c) => {
      const session = c.get("session");
      try {
        const request = c.req.valid("json");
        const { ancestorIds, response } = await reciteContainer(input.runtime, {
          expectedContainerId: c.req.valid("param").containerId,
          fingerprint: session.fingerprint,
          request,
          userId: session.userId,
        });
        await publishContainerMutationCreated({
          ancestorIds,
          expectedEventType: "container.recite",
          origin: { sessionId: session.id, userId: session.userId },
          publish: input.publish,
          request,
          response,
        });
        const transparencyProof =
          await resolveContainerManifestTransparencyProof(
            input.runtime,
            { priorityManifestHashes: [response.manifestHead.manifestHash] },
            {
              knownCheckpoints: readKnownTransparencyCheckpoints(
                c.req.valid("header"),
              ),
              postCommit: true,
            },
          );
        return c.json<ContainerReciteResponse>(
          transparencyProof === undefined
            ? response
            : { ...response, transparencyProof },
        );
      } catch (error) {
        const proofResponse = respondToTransparencyProofError(c, error);
        if (proofResponse) return proofResponse;
        if (error instanceof ContainerMutationError)
          return c.json(error.body ?? { error: error.message }, error.status);
        throw error;
      }
    },
  );
  return route;
}
