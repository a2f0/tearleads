import type { AccessEventType } from "@tearleads/crypto";
import {
  type ContainerMutationPathParams,
  createContainerOperation,
  createContainerWithMetadataDocumentOperation,
  deleteContainerOperation,
  moveContainerOperation,
  operationRoutePath,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
} from "@tearleads/validators/operation";
import type {
  ContainerCreateWithMetadataDocumentRequest,
  ContainerRotationRequest,
} from "@tearleads/validators/request";
import {
  CONTAINER_NOT_FOUND_ERROR_CODE,
  type ContainerCreateWithMetadataDocumentResponse,
  type ContainerDeleteResponse,
  type ContainerRotationResponse,
  type ContainerShareResponse,
} from "@tearleads/validators/response";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  DeleteContainerError,
  deleteContainer,
} from "../../services/containers/deleteContainer";
import {
  ContainerMutationError,
  createContainerWithMetadataDocument,
  mutateContainer,
} from "../../services/containers/mutations";
import { listGroupMemberUserIds } from "../../services/principals/listGroupMemberUserIds";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { publishDocumentUpdateCreatedEvent } from "../documents/mutationEvents";
import { respondToStatusError } from "../errorResponse";
import {
  publishCarriedContainerRekeys,
  publishContainerMutationCreated,
} from "./mutationEvents";

interface ContainerMutationsRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

type ContainerMutationOperation =
  | typeof createContainerOperation
  | typeof moveContainerOperation
  | typeof rekeyContainerOperation
  | typeof revokeContainerOperation;

type ContainerMutationRouteParams =
  | Record<string, never>
  | ContainerMutationPathParams;

interface AddContainerMutationRouteInput extends ContainerMutationsRouteDeps {
  readonly expectedEventType: AccessEventType;
  readonly operation: ContainerMutationOperation;
  readonly route: Hono<SessionEnv>;
}

function handleContainerMetadataCreateError(error: unknown) {
  if (error instanceof ContainerMutationError) {
    return {
      body: error.body ?? { error: error.message },
      status: error.status,
    };
  }

  return null;
}

interface ContainerMutationRequestInput {
  readonly expectedContainerId: string | undefined;
  readonly expectedEventType: AccessEventType;
  readonly readModelCursor?: string | undefined;
  readonly request: ContainerRotationRequest;
  readonly session: {
    readonly fingerprint: string;
    readonly id: string;
    readonly userId: string;
  };
}

/** Commit one container mutation, then publish its hints best-effort. */
async function commitContainerMutation(
  deps: Pick<ContainerMutationsRouteDeps, "publish" | "runtime">,
  input: ContainerMutationRequestInput,
): Promise<ContainerShareResponse> {
  const { expectedContainerId, expectedEventType, request, session } = input;
  const {
    ancestorIds,
    carriedAncestorIdsByContainerId,
    previousAncestorIds,
    previousParentId,
    readModel,
    response,
  } = await mutateContainer(deps.runtime, {
    expectedEventType,
    fingerprint: session.fingerprint,
    readModelCursor: input.readModelCursor,
    request,
    userId: session.userId,
    ...(expectedContainerId === undefined ? {} : { expectedContainerId }),
  });
  await publishContainerMutationCreated({
    ancestorIds,
    expectedEventType,
    origin: { sessionId: session.id, userId: session.userId },
    previousAncestorIds,
    previousParentId,
    publish: deps.publish,
    request,
    resolveGroupMemberUserIds: (groupId) =>
      listGroupMemberUserIds(deps.runtime, groupId),
    response,
  });
  await publishCarriedContainerRekeys({
    ancestorIdsByContainerId: carriedAncestorIdsByContainerId,
    carried: response.containerRekeys ?? [],
    origin: { sessionId: session.id, userId: session.userId },
    publish: deps.publish,
  });
  return readModel ? { ...response, readModel } : response;
}

function addContainerMutationRoute({
  expectedEventType,
  operation,
  publish,
  requireAuth,
  route,
  runtime,
}: AddContainerMutationRouteInput) {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    jsonRequestValidator(operation.body),
    pathParamsValidator<ContainerMutationRouteParams>(operation.params),
    async (c) => {
      try {
        const params = c.req.valid("param");
        return c.json<ContainerRotationResponse>(
          await commitContainerMutation(
            { publish, runtime },
            {
              expectedContainerId:
                "containerId" in params ? params.containerId : undefined,
              expectedEventType,
              request: c.req.valid("json"),
              session: c.get("session"),
            },
          ),
        );
      } catch (error) {
        if (error instanceof ContainerMutationError) {
          return c.json(error.body ?? { error: error.message }, error.status);
        }

        throw error;
      }
    },
  );
}

/** A share may also carry the sharer's read-model delta for its held cursor. */
function addShareContainerRoute({
  publish,
  requireAuth,
  route,
  runtime,
}: Omit<AddContainerMutationRouteInput, "expectedEventType" | "operation">) {
  route.on(
    shareContainerOperation.method,
    operationRoutePath(shareContainerOperation),
    requireAuth,
    jsonRequestValidator(shareContainerOperation.body),
    pathParamsValidator(shareContainerOperation.params),
    queryParamsValidator(shareContainerOperation.query),
    async (c) => {
      try {
        return c.json<ContainerShareResponse>(
          await commitContainerMutation(
            { publish, runtime },
            {
              expectedContainerId: c.req.valid("param").containerId,
              expectedEventType: "container.grant",
              readModelCursor: c.req.valid("query").readModelCursor,
              request: c.req.valid("json"),
              session: c.get("session"),
            },
          ),
        );
      } catch (error) {
        if (error instanceof ContainerMutationError) {
          return c.json(error.body ?? { error: error.message }, error.status);
        }

        throw error;
      }
    },
  );
}

async function createContainerWithMetadataDocumentResponse(input: {
  readonly fingerprint: string;
  readonly publish: ContainerMutationsRouteDeps["publish"];
  readonly request: ContainerCreateWithMetadataDocumentRequest;
  readonly runtime: ApiServiceRuntime;
  readonly sessionId: string;
  readonly userId: string;
}): Promise<ContainerCreateWithMetadataDocumentResponse> {
  const {
    containerAncestorIds,
    insertedMetadataUpdateIds,
    metadataContainerPaths,
    metadataContainerRekeys,
    metadataLinkedContainerIds,
    response,
  } = await createContainerWithMetadataDocument(input.runtime, {
    fingerprint: input.fingerprint,
    request: input.request,
    userId: input.userId,
  });
  const origin = { sessionId: input.sessionId, userId: input.userId };
  await publishContainerMutationCreated({
    ancestorIds: containerAncestorIds,
    expectedEventType: "container.create",
    origin,
    publish: input.publish,
    request: input.request.container,
    response: response.container,
  });
  for (const rekey of metadataContainerRekeys) {
    await publishContainerMutationCreated({
      ancestorIds: rekey.ancestorIds,
      expectedEventType: "container.rekey",
      origin,
      publish: input.publish,
      request: rekey.request,
      response: rekey.response,
    });
  }
  // A seeded create stands in for the metadata document's first sync, so it
  // carries that sync's update hint.
  if (insertedMetadataUpdateIds.length > 0) {
    await publishDocumentUpdateCreatedEvent({
      containerIds: metadataLinkedContainerIds,
      containerPaths: metadataContainerPaths,
      documentId: response.metadataDocument.id,
      origin,
      publish: input.publish,
      updateIds: insertedMetadataUpdateIds,
    });
  }

  return response;
}

function addDeleteContainerRoute({
  publish,
  requireAuth,
  route,
  runtime,
}: ContainerMutationsRouteDeps & { readonly route: Hono<SessionEnv> }): void {
  route.on(
    deleteContainerOperation.method,
    operationRoutePath(deleteContainerOperation),
    requireAuth,
    pathParamsValidator(deleteContainerOperation.params),
    queryParamsValidator(deleteContainerOperation.query),
    async (c) => {
      const session = c.get("session");
      const { containerId } = c.req.valid("param");

      try {
        const { ancestorIds, parentId, response } = await deleteContainer(
          runtime,
          {
            containerId,
            requiredAncestorId: c.req.valid("query").requiredAncestorId,
            userId: session.userId,
          },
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
        return respondToStatusError(c, error, DeleteContainerError, {
          code: CONTAINER_NOT_FOUND_ERROR_CODE,
          status: 404,
        });
      }
    },
  );
}

export function createContainerMutationsRoute({
  publish,
  requireAuth,
  runtime,
}: ContainerMutationsRouteDeps) {
  const route = new Hono<SessionEnv>();
  const routeDeps = { publish, requireAuth, route, runtime };

  route.on(
    createContainerWithMetadataDocumentOperation.method,
    operationRoutePath(createContainerWithMetadataDocumentOperation),
    requireAuth,
    jsonRequestValidator(createContainerWithMetadataDocumentOperation.body),
    async (c) => {
      const session = c.get("session");

      try {
        const request = c.req.valid("json");
        return c.json<ContainerCreateWithMetadataDocumentResponse>(
          await createContainerWithMetadataDocumentResponse({
            fingerprint: session.fingerprint,
            publish,
            request,
            runtime,
            sessionId: session.id,
            userId: session.userId,
          }),
        );
      } catch (error) {
        const mutationError = handleContainerMetadataCreateError(error);
        if (mutationError) {
          return c.json(mutationError.body, mutationError.status);
        }

        throw error;
      }
    },
  );

  addContainerMutationRoute({
    ...routeDeps,
    expectedEventType: "container.create",
    operation: createContainerOperation,
  });
  addShareContainerRoute(routeDeps);
  addContainerMutationRoute({
    ...routeDeps,
    expectedEventType: "container.revoke",
    operation: revokeContainerOperation,
  });
  addContainerMutationRoute({
    ...routeDeps,
    expectedEventType: "container.rekey",
    operation: rekeyContainerOperation,
  });
  addContainerMutationRoute({
    ...routeDeps,
    expectedEventType: "container.move",
    operation: moveContainerOperation,
  });
  addDeleteContainerRoute(routeDeps);

  return route;
}
