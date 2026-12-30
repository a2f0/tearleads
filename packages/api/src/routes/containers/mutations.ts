import type { AccessEventType } from "@tearleads/crypto";
import {
  type ContainerMutationPathParams,
  createContainerWithMetadataDocumentOperation,
  moveContainerOperation,
  operationRoutePath,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
} from "@tearleads/validators/operation";
import type {
  ContainerCreateWithMetadataDocumentRequest,
  ContainerRotationRequest,
  KnownTransparencyCheckpoints,
} from "@tearleads/validators/request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerRotationResponse,
  ContainerShareResponse,
} from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  ContainerMutationError,
  createContainerWithMetadataDocument,
  mutateContainer,
} from "../../services/containers/mutations";
import { publishAppliedContainerRekeyEvents } from "../../services/containers/rekeyEvents";
import { listGroupMemberUserIds } from "../../services/principals/listGroupMemberUserIds";
import type { ApiServiceRuntime } from "../../services/runtime";
import { resolveContainerManifestTransparencyProof } from "../../services/transparency/objectProofAttachment";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { publishDocumentUpdateCreatedEvent } from "../documents/mutationEvents";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";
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
  | typeof moveContainerOperation
  | typeof rekeyContainerOperation
  | typeof revokeContainerOperation;

type ContainerMutationRouteParams = ContainerMutationPathParams;

interface AddContainerMutationRouteInput extends ContainerMutationsRouteDeps {
  readonly expectedEventType: AccessEventType;
  readonly operation: ContainerMutationOperation;
  readonly route: Hono<SessionEnv>;
}

function respondToContainerMutationError(
  c: Context<SessionEnv>,
  error: unknown,
) {
  const proofResponse = respondToTransparencyProofError(c, error);
  if (proofResponse) return proofResponse;
  if (error instanceof ContainerMutationError) {
    return c.json(error.body ?? { error: error.message }, error.status);
  }
  throw error;
}

interface ContainerMutationRequestInput {
  readonly expectedContainerId: string | undefined;
  readonly expectedEventType: AccessEventType;
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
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
  const transparencyProof = await resolveContainerManifestTransparencyProof(
    deps.runtime,
    {
      manifestHashes: (response.containerRekeys ?? []).map(
        (rekey) => rekey.manifestHead.manifestHash,
      ),
      priorityManifestHashes: [response.manifestHead.manifestHash],
    },
    { knownCheckpoints: input.knownCheckpoints, postCommit: true },
  );
  return {
    ...response,
    ...(readModel ? { readModel } : {}),
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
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
    headersValidator(operation.headers),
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
              knownCheckpoints: readKnownTransparencyCheckpoints(
                c.req.valid("header"),
              ),
              request: c.req.valid("json"),
              session: c.get("session"),
            },
          ),
        );
      } catch (error) {
        return respondToContainerMutationError(c, error);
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
    headersValidator(shareContainerOperation.headers),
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
              knownCheckpoints: readKnownTransparencyCheckpoints(
                c.req.valid("header"),
              ),
              readModelCursor: c.req.valid("query").readModelCursor,
              request: c.req.valid("json"),
              session: c.get("session"),
            },
          ),
        );
      } catch (error) {
        return respondToContainerMutationError(c, error);
      }
    },
  );
}

async function createContainerWithMetadataDocumentResponse(input: {
  readonly fingerprint: string;
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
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
  await publishAppliedContainerRekeyEvents({
    containerRekeys: metadataContainerRekeys,
    label: "container mutation notification",
    origin,
    publish: input.publish,
  });
  await publishContainerMutationCreated({
    ancestorIds: containerAncestorIds,
    expectedEventType: "container.create",
    origin,
    publish: input.publish,
    request: input.request.container,
    response: response.container,
  });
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

  const transparencyProof = await resolveContainerManifestTransparencyProof(
    input.runtime,
    {
      dekRefs: [
        {
          contentKeyEpoch: response.metadataDocument.contentKeyEpoch,
          documentId: response.metadataDocument.id,
        },
      ],
      manifestHashes: metadataContainerRekeys.map(
        (rekey) => rekey.response.manifestHead.manifestHash,
      ),
      priorityManifestHashes: [
        response.container.manifestHead.manifestHash,
        response.metadataDocument.manifestHash,
      ],
    },
    { knownCheckpoints: input.knownCheckpoints, postCommit: true },
  );
  return transparencyProof === undefined
    ? response
    : { ...response, transparencyProof };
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
    headersValidator(createContainerWithMetadataDocumentOperation.headers),
    jsonRequestValidator(createContainerWithMetadataDocumentOperation.body),
    async (c) => {
      const session = c.get("session");

      try {
        const request = c.req.valid("json");
        return c.json<ContainerCreateWithMetadataDocumentResponse>(
          await createContainerWithMetadataDocumentResponse({
            fingerprint: session.fingerprint,
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            publish,
            request,
            runtime,
            sessionId: session.id,
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToContainerMutationError(c, error);
      }
    },
  );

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

  return route;
}
