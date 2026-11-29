import {
  createDocumentOperation,
  documentSyncOperation,
  getDocumentPurgeProofOperation,
  linkDocumentOperation,
  operationRoutePath,
  purgeDocumentOperation,
  unlinkDocumentOperation,
} from "@tearleads/validators/operation";
import type {
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
  DocumentPurgeRequest,
  DocumentSyncRequest,
} from "@tearleads/validators/request";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentCreateResponse,
  type DocumentLinkSetMutationResponse,
  type DocumentMutationFailureResponse,
  type DocumentNotFoundErrorResponse,
  type DocumentPurgeProofResponse,
  type DocumentPurgeResponse,
  type DocumentSyncErrorResponse,
  type DocumentSyncResponse,
  isDocumentSyncErrorCode,
} from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_REQUEST_BYTES } from "@tearleads/validators/util";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  createDocument,
  DocumentMutationError,
  getDocumentPurgeProof,
  mutateDocumentLinkSet,
  purgeDocument,
  syncDocument,
} from "../../services/documents/documentMutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { isCanonicalLowercaseUuid } from "../../utils/postgresSql";
import {
  jsonRequestValidator,
  requestBodyLimit,
} from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { toPrincipalHistoryPreparationResponse } from "../principals/preparationResponse";
import {
  publishDocumentMutationCreatedEvent,
  publishDocumentPurgeEvent,
  publishDocumentSyncContainerRekeyEvents,
  publishDocumentUpdateCreatedEvent,
} from "./mutationEvents";

interface DocumentMutationsRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

type DocumentRouteContext = Context<SessionEnv>;
type DocumentLinkSetEventType = "document.link" | "document.unlink";
function handleDocumentMutationError(error: unknown) {
  if (error instanceof DocumentMutationError) {
    return {
      code: error.code,
      details: error.details,
      error: error.message,
      status: error.status,
    };
  }

  throw error;
}

/** Why a staged baseline's stage refused the commit, when it did. */
function baselineStageCodeField(
  error: ReturnType<typeof handleDocumentMutationError>,
) {
  const baselineStageCode = error.details?.baselineStageCode;
  return baselineStageCode === undefined ? {} : { baselineStageCode };
}

function documentMutationErrorBody(
  error: ReturnType<typeof handleDocumentMutationError>,
): DocumentMutationFailureResponse {
  return {
    ...baselineStageCodeField(error),
    ...(error.code === undefined ? {} : { code: error.code }),
    error: error.error,
  };
}

export function documentSyncErrorBody(
  error: ReturnType<typeof handleDocumentMutationError>,
): DocumentSyncErrorResponse {
  const code = isDocumentSyncErrorCode(error.code)
    ? error.code
    : DOCUMENT_SYNC_ERROR_CODES.conflict;
  if (code === DOCUMENT_SYNC_ERROR_CODES.stateStale) {
    return {
      code,
      error: error.error,
      ...(error.details?.principalHeads
        ? { principalHeads: [...error.details.principalHeads] }
        : {}),
    };
  }
  if (
    code === DOCUMENT_SYNC_ERROR_CODES.peerOwned ||
    code === DOCUMENT_SYNC_ERROR_CODES.dependencyUncommitted
  ) {
    return {
      code,
      error: error.error,
      ...(error.details?.peerFrontiers
        ? { peerFrontiers: [...error.details.peerFrontiers] }
        : {}),
    };
  }
  return { ...baselineStageCodeField(error), code, error: error.error };
}

async function respondWithDocumentCreate(
  c: DocumentRouteContext,
  input: {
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
    return c.json<DocumentCreateResponse>(response);
  } catch (error) {
    const result = handleDocumentMutationError(error);
    return c.json<DocumentMutationFailureResponse>(
      documentMutationErrorBody(result),
      result.status,
    );
  }
}

async function respondWithDocumentLinkSetMutation(
  c: DocumentRouteContext,
  input: {
    readonly documentId: string;
    readonly eventType: DocumentLinkSetEventType;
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
    const {
      containerPaths,
      containerRekeys,
      insertedUpdateIds,
      linkedContainerIds,
      response,
    } = await mutateDocumentLinkSet(input.runtime, {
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
    return c.json<DocumentLinkSetMutationResponse>(response);
  } catch (error) {
    const result = handleDocumentMutationError(error);
    return c.json<DocumentMutationFailureResponse>(
      documentMutationErrorBody(result),
      result.status,
    );
  }
}

async function respondWithDocumentSync(
  c: DocumentRouteContext,
  input: {
    readonly documentId: string;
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

    // Broadcast only when this sync inserted new content; idempotent retries
    // re-acknowledge already-stored updates without re-pinging peers.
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

    return c.json<DocumentSyncResponse>(response);
  } catch (error) {
    const result = handleDocumentMutationError(error);
    if (result.status === 409) {
      return c.json<DocumentSyncErrorResponse>(
        documentSyncErrorBody(result),
        result.status,
      );
    }
    if (
      result.status === 404 &&
      result.code === DOCUMENT_NOT_FOUND_ERROR_CODE
    ) {
      // Positively-verified deletion: the only 404 body that authorizes the
      // client's destructive local teardown. Every other 404 stays code-less
      // and the client fails closed on it.
      return c.json<DocumentNotFoundErrorResponse>(
        { code: result.code, error: result.error },
        result.status,
      );
    }
    return c.json({ error: result.error }, result.status);
  }
}

async function respondWithDocumentPurge(
  c: DocumentRouteContext,
  input: {
    readonly documentId: string;
    readonly publish: DocumentMutationsRouteDeps["publish"];
    readonly request: DocumentPurgeRequest;
    readonly runtime: ApiServiceRuntime;
  },
) {
  const { documentId } = input;
  if (!isCanonicalLowercaseUuid(documentId)) {
    return c.json({ error: "Invalid documentId" }, 400);
  }
  const session = c.get("session");

  try {
    const { containerIds, containerPaths, response } = await purgeDocument(
      input.runtime,
      {
        documentId,
        fingerprint: session.fingerprint,
        request: input.request,
        userId: session.userId,
      },
    );
    await publishDocumentPurgeEvent({
      containerIds,
      containerPaths,
      documentId,
      origin: { sessionId: session.id, userId: session.userId },
      publish: input.publish,
    });
    return c.json<DocumentPurgeResponse>(response);
  } catch (error) {
    const preparation = toPrincipalHistoryPreparationResponse(error);
    if (preparation) return preparation;
    const result = handleDocumentMutationError(error);
    return c.json<DocumentMutationFailureResponse>(
      documentMutationErrorBody(result),
      result.status,
    );
  }
}

async function respondWithDocumentPurgeProof(
  c: DocumentRouteContext,
  input: {
    readonly documentId: string;
    readonly documentCheckpointManifestHash?: string | undefined;
    readonly runtime: ApiServiceRuntime;
  },
) {
  const session = c.get("session");

  try {
    return c.json<DocumentPurgeProofResponse>(
      await getDocumentPurgeProof(input.runtime, {
        documentCheckpointManifestHash: input.documentCheckpointManifestHash,
        documentId: input.documentId,
        userId: session.userId,
      }),
    );
  } catch (error) {
    const preparation = toPrincipalHistoryPreparationResponse(error);
    if (preparation) return preparation;
    const result = handleDocumentMutationError(error);
    return c.json<DocumentMutationFailureResponse>(
      documentMutationErrorBody(result),
      result.status,
    );
  }
}

function registerDocumentPurgeRoutes(
  route: Hono<SessionEnv>,
  input: DocumentMutationsRouteDeps,
): void {
  route.on(
    purgeDocumentOperation.method,
    operationRoutePath(purgeDocumentOperation),
    input.requireAuth,
    pathParamsValidator(purgeDocumentOperation.params),
    jsonRequestValidator(purgeDocumentOperation.body),
    (c) =>
      respondWithDocumentPurge(c, {
        documentId: c.req.valid("param").documentId,
        publish: input.publish,
        request: c.req.valid("json"),
        runtime: input.runtime,
      }),
  );
  route.on(
    getDocumentPurgeProofOperation.method,
    operationRoutePath(getDocumentPurgeProofOperation),
    input.requireAuth,
    pathParamsValidator(getDocumentPurgeProofOperation.params),
    queryParamsValidator(getDocumentPurgeProofOperation.query),
    (c) =>
      respondWithDocumentPurgeProof(c, {
        documentCheckpointManifestHash:
          c.req.valid("query").documentCheckpointManifestHash,
        documentId: c.req.valid("param").documentId,
        runtime: input.runtime,
      }),
  );
}

export function createDocumentMutationsRoute({
  publish,
  requireAuth,
  runtime,
}: DocumentMutationsRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    createDocumentOperation.method,
    operationRoutePath(createDocumentOperation),
    requireAuth,
    jsonRequestValidator(createDocumentOperation.body),
    (c) =>
      respondWithDocumentCreate(c, {
        publish,
        request: c.req.valid("json"),
        runtime,
      }),
  );

  route.on(
    linkDocumentOperation.method,
    operationRoutePath(linkDocumentOperation),
    requireAuth,
    pathParamsValidator(linkDocumentOperation.params),
    jsonRequestValidator(linkDocumentOperation.body),
    (c) =>
      respondWithDocumentLinkSetMutation(c, {
        documentId: c.req.valid("param").documentId,
        eventType: "document.link",
        publish,
        request: c.req.valid("json"),
        runtime,
      }),
  );

  route.on(
    unlinkDocumentOperation.method,
    operationRoutePath(unlinkDocumentOperation),
    requireAuth,
    pathParamsValidator(unlinkDocumentOperation.params),
    jsonRequestValidator(unlinkDocumentOperation.body),
    (c) =>
      respondWithDocumentLinkSetMutation(c, {
        documentId: c.req.valid("param").documentId,
        eventType: "document.unlink",
        publish,
        request: c.req.valid("json"),
        runtime,
      }),
  );

  route.on(
    documentSyncOperation.method,
    operationRoutePath(documentSyncOperation),
    requireAuth,
    pathParamsValidator(documentSyncOperation.params),
    requestBodyLimit({
      maxBytes: MAX_DOCUMENT_SYNC_REQUEST_BYTES,
      onTooLarge: (c) => c.json({ error: "Request body too large" }, 413),
    }),
    jsonRequestValidator(documentSyncOperation.body),
    (c) =>
      respondWithDocumentSync(c, {
        documentId: c.req.valid("param").documentId,
        publish,
        request: c.req.valid("json"),
        runtime,
      }),
  );

  registerDocumentPurgeRoutes(route, { publish, requireAuth, runtime });

  return route;
}
