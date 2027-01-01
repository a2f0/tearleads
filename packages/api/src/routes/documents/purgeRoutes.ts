import {
  getDocumentPurgeProofOperation,
  purgeDocumentOperation,
} from "@tearleads/validators/operation";
import type {
  DocumentPurgeRequest,
  KnownTransparencyCheckpoints,
} from "@tearleads/validators/request";
import type {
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
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { queryParamsValidator } from "../../validators/queryParams";
import { toPrincipalHistoryPreparationResponse } from "../principals/preparationResponse";
import {
  respondToDocumentMutationFailure,
  withValidDocumentId,
} from "./mutationErrorResponses";
import { publishDocumentPurgeEvent } from "./mutationEvents";
import {
  registerDocumentParamBodyRoute,
  registerDocumentParamQueryRoute,
} from "./registerDocumentRoute";

export interface DocumentPurgeRoutesDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

async function respondDocumentPurgeJson<T extends object>(
  c: Context<SessionEnv>,
  load: () => Promise<T>,
): Promise<Response> {
  try {
    return c.json<T>(await load());
  } catch (error) {
    return (
      toPrincipalHistoryPreparationResponse(error) ??
      respondToDocumentMutationFailure(c, error)
    );
  }
}

function respondWithDocumentPurge(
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
  return withValidDocumentId(c, documentId, (session) =>
    respondDocumentPurgeJson<DocumentPurgeResponse>(c, async () => {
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
        await resolveDocumentPurgeWithTransparencyProof(
          input.runtime,
          response,
          {
            knownCheckpoints: input.knownCheckpoints,
            postCommit: true,
          },
        );
      return transparencyProof === undefined
        ? { ...response, policyEvidence }
        : { ...response, policyEvidence, transparencyProof };
    }),
  );
}

export function registerDocumentPurgeRoutes(
  route: Hono<SessionEnv>,
  { publish, requireAuth, runtime }: DocumentPurgeRoutesDeps,
): void {
  registerDocumentParamBodyRoute(
    route,
    requireAuth,
    purgeDocumentOperation,
    jsonRequestValidator(purgeDocumentOperation.body),
    (c, { body, documentId, knownCheckpoints }) =>
      respondWithDocumentPurge(c, {
        documentId,
        knownCheckpoints,
        publish,
        request: body,
        runtime,
      }),
  );

  registerDocumentParamQueryRoute(
    route,
    requireAuth,
    getDocumentPurgeProofOperation,
    queryParamsValidator(getDocumentPurgeProofOperation.query),
    (c, { documentId, knownCheckpoints, query }) =>
      respondDocumentPurgeJson<DocumentPurgeProofResponse>(c, () =>
        getDocumentPurgeProof(runtime, {
          documentCheckpointManifestHash: query.documentCheckpointManifestHash,
          documentId,
          knownCheckpoints,
          userId: c.get("session").userId,
        }),
      ),
  );
}
