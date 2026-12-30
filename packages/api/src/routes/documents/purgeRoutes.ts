import {
  getDocumentPurgeProofOperation,
  operationRoutePath,
  purgeDocumentOperation,
} from "@tearleads/validators/operation";
import type {
  DocumentPurgeRequest,
  KnownTransparencyCheckpoints,
} from "@tearleads/validators/request";
import type {
  DocumentMutationFailureResponse,
  DocumentPurgeProofResponse,
  DocumentPurgeResponse,
} from "@tearleads/validators/response";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import {
  getDocumentPurgeProof,
  purgeDocument,
} from "../../services/documents/documentMutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { resolveDocumentPurgeWithTransparencyProof } from "../../services/transparency/documentProofAttachment";
import { isCanonicalLowercaseUuid } from "../../utils/postgresSql";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { queryParamsValidator } from "../../validators/queryParams";
import { toPrincipalHistoryPreparationResponse } from "../principals/preparationResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";
import {
  documentMutationErrorBody,
  handleDocumentMutationError,
} from "./mutationErrorResponses";
import { publishDocumentPurgeEvent } from "./mutationEvents";

export interface DocumentPurgeRoutesDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

async function respondWithDocumentPurge(
  c: Context<SessionEnv>,
  input: {
    readonly documentId: string;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly publish: DocumentPurgeRoutesDeps["publish"];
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
    const { policyEvidence, transparencyProof } =
      await resolveDocumentPurgeWithTransparencyProof(input.runtime, response, {
        knownCheckpoints: input.knownCheckpoints,
        postCommit: true,
      });
    return c.json<DocumentPurgeResponse>(
      transparencyProof === undefined
        ? { ...response, policyEvidence }
        : { ...response, policyEvidence, transparencyProof },
    );
  } catch (error) {
    const proofError = respondToTransparencyProofError(c, error);
    if (proofError) return proofError;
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
  c: Context<SessionEnv>,
  input: {
    readonly documentCheckpointManifestHash?: string | undefined;
    readonly documentId: string;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly runtime: ApiServiceRuntime;
  },
) {
  const session = c.get("session");

  try {
    return c.json<DocumentPurgeProofResponse>(
      await getDocumentPurgeProof(input.runtime, {
        documentCheckpointManifestHash: input.documentCheckpointManifestHash,
        documentId: input.documentId,
        knownCheckpoints: input.knownCheckpoints,
        userId: session.userId,
      }),
    );
  } catch (error) {
    const proofError = respondToTransparencyProofError(c, error);
    if (proofError) return proofError;
    const preparation = toPrincipalHistoryPreparationResponse(error);
    if (preparation) return preparation;
    const result = handleDocumentMutationError(error);
    return c.json<DocumentMutationFailureResponse>(
      documentMutationErrorBody(result),
      result.status,
    );
  }
}

export function registerDocumentPurgeRoutes(
  route: Hono<SessionEnv>,
  input: DocumentPurgeRoutesDeps,
): void {
  route.on(
    purgeDocumentOperation.method,
    operationRoutePath(purgeDocumentOperation),
    input.requireAuth,
    headersValidator(purgeDocumentOperation.headers),
    pathParamsValidator(purgeDocumentOperation.params),
    jsonRequestValidator(purgeDocumentOperation.body),
    (c) =>
      respondWithDocumentPurge(c, {
        documentId: c.req.valid("param").documentId,
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
        publish: input.publish,
        request: c.req.valid("json"),
        runtime: input.runtime,
      }),
  );
  route.on(
    getDocumentPurgeProofOperation.method,
    operationRoutePath(getDocumentPurgeProofOperation),
    input.requireAuth,
    headersValidator(getDocumentPurgeProofOperation.headers),
    pathParamsValidator(getDocumentPurgeProofOperation.params),
    queryParamsValidator(getDocumentPurgeProofOperation.query),
    (c) =>
      respondWithDocumentPurgeProof(c, {
        documentCheckpointManifestHash:
          c.req.valid("query").documentCheckpointManifestHash,
        documentId: c.req.valid("param").documentId,
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
        runtime: input.runtime,
      }),
  );
}
