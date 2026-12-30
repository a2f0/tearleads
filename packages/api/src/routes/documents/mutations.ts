import {
  createDocumentOperation,
  documentSyncOperation,
  linkDocumentOperation,
  operationRoutePath,
  queryDocumentPullsOperation,
  unlinkDocumentOperation,
} from "@tearleads/validators/operation";
import type {
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
  DocumentSyncRequest,
  KnownTransparencyCheckpoints,
  QueryDocumentPullsRequest,
} from "@tearleads/validators/request";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentCreateResponse,
  type DocumentLinkSetMutationResponse,
  type DocumentMutationFailureResponse,
  type DocumentNotFoundErrorResponse,
  type DocumentSyncBadRequestErrorResponse,
  type DocumentSyncErrorResponse,
  type DocumentSyncResponse,
  type QueryDocumentPullsResponse,
  type TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_REQUEST_BYTES } from "@tearleads/validators/util";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  createDocument,
  mutateDocumentLinkSet,
  queryDocumentPulls,
  syncDocument,
} from "../../services/documents/documentMutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { attachDocumentSyncTransparencyProof } from "../../services/transparency/documentProofAttachment";
import { resolveContainerManifestTransparencyProof } from "../../services/transparency/objectProofAttachment";
import { TransparencyProofServiceError } from "../../services/transparency/proofAttachment";
import { isCanonicalLowercaseUuid } from "../../utils/postgresSql";
import { headersValidator } from "../../validators/headers";
import {
  jsonRequestValidator,
  requestBodyLimit,
} from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";
import {
  documentMutationErrorBody,
  documentSyncErrorBody,
  handleDocumentMutationError,
} from "./mutationErrorResponses";
import {
  publishDocumentMutationCreatedEvent,
  publishDocumentSyncContainerRekeyEvents,
  publishDocumentUpdateCreatedEvent,
} from "./mutationEvents";
import { registerDocumentPurgeRoutes } from "./purgeRoutes";

export { documentSyncErrorBody } from "./mutationErrorResponses";

interface DocumentMutationsRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

type DocumentRouteContext = Context<SessionEnv>;
type DocumentLinkSetEventType = "document.link" | "document.unlink";

async function attachDocumentManifestMutationProof<
  TResponse extends {
    readonly contentKeyEpoch: number;
    readonly id: string;
    readonly manifestHash: string;
  },
>(input: {
  readonly containerRekeys: readonly {
    readonly response: {
      readonly manifestHead: { readonly manifestHash: string };
    };
  }[];
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  readonly response: TResponse;
  readonly runtime: ApiServiceRuntime;
}): Promise<
  TResponse & { readonly transparencyProof?: TransparencyProofEnvelope }
> {
  const transparencyProof = await resolveContainerManifestTransparencyProof(
    input.runtime,
    {
      dekRefs: [
        {
          contentKeyEpoch: input.response.contentKeyEpoch,
          documentId: input.response.id,
        },
      ],
      manifestHashes: input.containerRekeys.map(
        (rekey) => rekey.response.manifestHead.manifestHash,
      ),
      priorityManifestHashes: [input.response.manifestHash],
    },
    { knownCheckpoints: input.knownCheckpoints, postCommit: true },
  );
  return transparencyProof === undefined
    ? input.response
    : { ...input.response, transparencyProof };
}

function respondToDocumentMutationFailure(
  c: DocumentRouteContext,
  error: unknown,
) {
  const proofError = respondToTransparencyProofError(c, error);
  if (proofError) return proofError;
  const result = handleDocumentMutationError(error);
  return c.json<DocumentMutationFailureResponse>(
    documentMutationErrorBody(result),
    result.status,
  );
}

async function respondWithDocumentCreate(
  c: DocumentRouteContext,
  input: {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly publish: DocumentMutationsRouteDeps["publish"];
    readonly request: DocumentCreateRequest;
    readonly runtime: ApiServiceRuntime;
  },
) {
  const session = c.get("session");

  try {
    const {
      containerPaths,
      containerRekeys,
      insertedUpdateIds,
      linkedContainerIds,
      response,
    } = await createDocument(input.runtime, {
      fingerprint: session.fingerprint,
      request: input.request,
      userId: session.userId,
    });
    const origin = { sessionId: session.id, userId: session.userId };
    await publishDocumentSyncContainerRekeyEvents({
      containerRekeys,
      origin,
      publish: input.publish,
    });
    // A seeded create stands in for the first sync, so it carries that sync's
    // update hint; peers learn of the new document from it.
    if (insertedUpdateIds.length > 0) {
      await publishDocumentUpdateCreatedEvent({
        containerIds: linkedContainerIds,
        containerPaths,
        documentId: response.id,
        origin,
        publish: input.publish,
        updateIds: insertedUpdateIds,
      });
    }
    return c.json<DocumentCreateResponse>(
      await attachDocumentManifestMutationProof({
        containerRekeys,
        knownCheckpoints: input.knownCheckpoints,
        response,
        runtime: input.runtime,
      }),
    );
  } catch (error) {
    return respondToDocumentMutationFailure(c, error);
  }
}

async function respondWithDocumentLinkSetMutation(
  c: DocumentRouteContext,
  input: {
    readonly documentId: string;
    readonly eventType: DocumentLinkSetEventType;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly publish: DocumentMutationsRouteDeps["publish"];
    readonly request: DocumentLinkSetMutationRequest;
    readonly runtime: ApiServiceRuntime;
  },
) {
  const { documentId } = input;
  if (!isCanonicalLowercaseUuid(documentId)) {
    return c.json({ error: "Invalid documentId" }, 400);
  }
  const session = c.get("session");

  try {
    const { containerPaths, containerRekeys, linkedContainerIds, response } =
      await mutateDocumentLinkSet(input.runtime, {
        documentId,
        eventType: input.eventType,
        fingerprint: session.fingerprint,
        request: input.request,
        userId: session.userId,
      });
    const origin = { sessionId: session.id, userId: session.userId };
    await publishDocumentSyncContainerRekeyEvents({
      containerRekeys,
      origin,
      publish: input.publish,
    });
    await publishDocumentMutationCreatedEvent({
      containerPaths,
      documentId,
      eventType: input.eventType,
      linkedContainerIds,
      origin,
      publish: input.publish,
      request: input.request,
    });
    return c.json<DocumentLinkSetMutationResponse>(
      await attachDocumentManifestMutationProof({
        containerRekeys,
        knownCheckpoints: input.knownCheckpoints,
        response,
        runtime: input.runtime,
      }),
    );
  } catch (error) {
    return respondToDocumentMutationFailure(c, error);
  }
}

function respondToDocumentSyncError(c: DocumentRouteContext, error: unknown) {
  if (error instanceof TransparencyProofServiceError) {
    if (error.status === 409) {
      return c.json<DocumentSyncErrorResponse>(
        { code: DOCUMENT_SYNC_ERROR_CODES.conflict, error: error.message },
        409,
      );
    }
    const proofError = respondToTransparencyProofError(c, error);
    if (proofError) return proofError;
  }
  const result = handleDocumentMutationError(error);
  if (result.status === 409) {
    return c.json<DocumentSyncErrorResponse>(
      documentSyncErrorBody(result),
      result.status,
    );
  }
  if (result.status === 404 && result.code === DOCUMENT_NOT_FOUND_ERROR_CODE) {
    // Positively-verified deletion: the only 404 body that authorizes the
    // client's destructive local teardown. Every other 404 stays code-less
    // and the client fails closed on it.
    return c.json<DocumentNotFoundErrorResponse>(
      { code: result.code, error: result.error },
      result.status,
    );
  }
  if (
    result.status === 400 &&
    result.code === DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE
  ) {
    return c.json<DocumentSyncBadRequestErrorResponse>(
      { code: result.code, error: result.error },
      result.status,
    );
  }
  return c.json({ error: result.error }, result.status);
}

async function respondWithDocumentSync(
  c: DocumentRouteContext,
  input: {
    readonly documentId: string;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
    readonly request: DocumentSyncRequest;
    readonly runtime: ApiServiceRuntime;
  },
) {
  const { documentId } = input;
  if (!isCanonicalLowercaseUuid(documentId)) {
    return c.json({ error: "Invalid documentId" }, 400);
  }
  const session = c.get("session");

  try {
    const {
      containerPaths,
      containerRekeys,
      createdContentKeyEpoch,
      insertedUpdateIds,
      linkedContainerIds,
      response,
    } = await syncDocument(input.runtime, {
      documentId,
      fingerprint: session.fingerprint,
      request: input.request,
      userId: session.userId,
    });
    const origin = { sessionId: session.id, userId: session.userId };
    await publishDocumentSyncContainerRekeyEvents({
      containerRekeys,
      origin,
      publish: input.publish,
    });
    // Broadcast only when this sync inserted new content. An idempotent retry
    // re-acknowledges updates that already exist (they stay in the response's
    // acceptedOutgoingUpdateIds for the caller's own reconciliation), but
    // inserts nothing new, so re-pinging peers would be a redundant pull. The
    // updates were already broadcast when first inserted; a peer that missed
    // that hint recovers on its next reconcile, per the lossy-hint contract.
    if (insertedUpdateIds.length > 0) {
      await publishDocumentUpdateCreatedEvent({
        containerIds: linkedContainerIds,
        containerPaths,
        documentId,
        origin,
        publish: input.publish,
        updateIds: insertedUpdateIds,
      });
    }

    const requestedContentKeyEpoch =
      input.request.contentKeyBundle?.contentKeyEpoch;
    const hasWrites =
      input.request.outgoingUpdates.length > 0 ||
      containerRekeys.length > 0 ||
      createdContentKeyEpoch !== undefined ||
      requestedContentKeyEpoch !== undefined;
    const transparencyProof = await resolveContainerManifestTransparencyProof(
      input.runtime,
      {
        dekRefs: [
          ...(createdContentKeyEpoch === undefined
            ? []
            : [{ contentKeyEpoch: createdContentKeyEpoch, documentId }]),
          ...(requestedContentKeyEpoch === undefined
            ? []
            : [{ contentKeyEpoch: requestedContentKeyEpoch, documentId }]),
          ...response.contentKeyBundles.map((bundle) => ({
            contentKeyEpoch: bundle.contentKeyEpoch,
            documentId,
          })),
        ],
        priorityManifestHashes: containerRekeys.map(
          (rekey) => rekey.response.manifestHead.manifestHash,
        ),
      },
      { knownCheckpoints: input.knownCheckpoints, postCommit: hasWrites },
    );

    return c.json<DocumentSyncResponse>(
      await attachDocumentSyncTransparencyProof(
        input.runtime,
        documentId,
        response,
        transparencyProof,
      ),
    );
  } catch (error) {
    return respondToDocumentSyncError(c, error);
  }
}

async function respondWithQueryDocumentPulls(
  c: DocumentRouteContext,
  input: {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly request: QueryDocumentPullsRequest;
    readonly runtime: ApiServiceRuntime;
  },
) {
  const session = c.get("session");
  try {
    return c.json<QueryDocumentPullsResponse>(
      await queryDocumentPulls(input.runtime, {
        fingerprint: session.fingerprint,
        knownCheckpoints: input.knownCheckpoints,
        request: input.request,
        userId: session.userId,
      }),
    );
  } catch (error) {
    const proofError = respondToTransparencyProofError(c, error);
    if (proofError) return proofError;
    const result = handleDocumentMutationError(error);
    if (result.status === 400 || result.status === 503) {
      return c.json({ error: result.error }, result.status);
    }
    throw error;
  }
}

function registerDocumentSyncRoutes(
  route: Hono<SessionEnv>,
  { publish, requireAuth, runtime }: DocumentMutationsRouteDeps,
) {
  route.on(
    queryDocumentPullsOperation.method,
    operationRoutePath(queryDocumentPullsOperation),
    requireAuth,
    headersValidator(queryDocumentPullsOperation.headers),
    requestBodyLimit({
      maxBytes: MAX_DOCUMENT_SYNC_REQUEST_BYTES,
      onTooLarge: (c) => c.json({ error: "Request body too large" }, 413),
    }),
    jsonRequestValidator(queryDocumentPullsOperation.body),
    (c) =>
      respondWithQueryDocumentPulls(c, {
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
        request: c.req.valid("json"),
        runtime,
      }),
  );

  route.on(
    documentSyncOperation.method,
    operationRoutePath(documentSyncOperation),
    requireAuth,
    headersValidator(documentSyncOperation.headers),
    pathParamsValidator(documentSyncOperation.params),
    requestBodyLimit({
      maxBytes: MAX_DOCUMENT_SYNC_REQUEST_BYTES,
      onTooLarge: (c) => c.json({ error: "Request body too large" }, 413),
    }),
    jsonRequestValidator(documentSyncOperation.body),
    (c) =>
      respondWithDocumentSync(c, {
        documentId: c.req.valid("param").documentId,
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
        publish,
        request: c.req.valid("json"),
        runtime,
      }),
  );
}

export function createDocumentMutationsRoute(deps: DocumentMutationsRouteDeps) {
  const { publish, requireAuth, runtime } = deps;
  const route = new Hono<SessionEnv>();

  route.on(
    createDocumentOperation.method,
    operationRoutePath(createDocumentOperation),
    requireAuth,
    headersValidator(createDocumentOperation.headers),
    jsonRequestValidator(createDocumentOperation.body),
    (c) =>
      respondWithDocumentCreate(c, {
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
        publish,
        request: c.req.valid("json"),
        runtime,
      }),
  );

  for (const [operation, eventType] of [
    [linkDocumentOperation, "document.link"],
    [unlinkDocumentOperation, "document.unlink"],
  ] as const) {
    route.on(
      operation.method,
      operationRoutePath(operation),
      requireAuth,
      headersValidator(operation.headers),
      pathParamsValidator(operation.params),
      jsonRequestValidator(operation.body),
      (c) =>
        respondWithDocumentLinkSetMutation(c, {
          documentId: c.req.valid("param").documentId,
          eventType,
          knownCheckpoints: readKnownTransparencyCheckpoints(
            c.req.valid("header"),
          ),
          publish,
          request: c.req.valid("json"),
          runtime,
        }),
    );
  }

  registerDocumentSyncRoutes(route, deps);
  registerDocumentPurgeRoutes(route, deps);

  return route;
}
