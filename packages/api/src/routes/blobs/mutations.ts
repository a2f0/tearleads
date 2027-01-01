import {
  bindBlobAttachmentOperation,
  detachBlobAttachmentOperation,
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  BlobAttachmentBindResponse,
  BlobAttachmentDetachResponse,
} from "@tearleads/validators/response";
import {
  type Context,
  Hono,
  type MiddlewareHandler,
  type TypedResponse,
} from "hono";
import type { SessionEnv } from "../../middleware/session";
import {
  BlobMutationError,
  bindBlobAttachment,
  detachBlobAttachment,
} from "../../services/blobs/blobMutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import { respondToStatusError } from "../errorResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

interface BlobMutationsRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

interface BlobAttachmentOperation extends Pick<HttpOperation, "path"> {
  readonly method: "POST";
}

type BlobValidatedMiddleware<TOut extends Record<string, unknown>> =
  MiddlewareHandler<
    SessionEnv,
    string,
    { out: TOut },
    Response | TypedResponse
  >;

interface AttachmentActorContext {
  readonly fingerprint: string;
  readonly knownCheckpoints: KnownTransparencyCheckpoints | undefined;
  readonly sessionId: string;
  readonly userId: string;
}

// A blob failure carries at most one code: the shared `container_unavailable`,
// so a bind/detach refused for a deleted container is coded like the document
// and container mutations that share the path resolver (#2278 #4), or
// `attachment_document_changed`, which the client retries after a pull.
function respondToBlobMutationError(
  c: Context<SessionEnv>,
  error: unknown,
): Response {
  return respondToStatusError(
    c,
    error,
    BlobMutationError,
    error instanceof BlobMutationError && error.code
      ? { code: error.code, status: error.status }
      : undefined,
  );
}

function registerAttachmentMutationRoute<
  TParams,
  TBody,
  THeaders extends Parameters<typeof readKnownTransparencyCheckpoints>[0],
  TResponse extends object,
>(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: BlobAttachmentOperation,
  validators: {
    readonly body: BlobValidatedMiddleware<{ json: TBody }>;
    readonly headers: BlobValidatedMiddleware<{ header: THeaders }>;
    readonly params: BlobValidatedMiddleware<{ param: TParams }>;
  },
  handle: (
    params: TParams,
    request: TBody,
    actor: AttachmentActorContext,
  ) => Promise<TResponse>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    validators.headers,
    validators.body,
    validators.params,
    async (c) => {
      const session = c.get("session");
      try {
        return c.json<TResponse>(
          await handle(c.req.valid("param"), c.req.valid("json"), {
            fingerprint: session.fingerprint,
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            sessionId: session.id,
            userId: session.userId,
          }),
        );
      } catch (error) {
        return (
          respondToTransparencyProofError(c, error) ??
          respondToBlobMutationError(c, error)
        );
      }
    },
  );
}

export function createBlobMutationsRoute({
  requireAuth,
  runtime,
}: BlobMutationsRouteDeps) {
  const route = new Hono<SessionEnv>();

  registerAttachmentMutationRoute(
    route,
    requireAuth,
    bindBlobAttachmentOperation,
    {
      body: jsonRequestValidator(bindBlobAttachmentOperation.body),
      headers: headersValidator(bindBlobAttachmentOperation.headers),
      params: pathParamsValidator(
        bindBlobAttachmentOperation.params,
        "Invalid attachment route",
      ),
    },
    ({ blobId }, request, actor): Promise<BlobAttachmentBindResponse> =>
      bindBlobAttachment(runtime, { ...actor, blobId, request }),
  );

  registerAttachmentMutationRoute(
    route,
    requireAuth,
    detachBlobAttachmentOperation,
    {
      body: jsonRequestValidator(detachBlobAttachmentOperation.body),
      headers: headersValidator(detachBlobAttachmentOperation.headers),
      params: pathParamsValidator(
        detachBlobAttachmentOperation.params,
        "Invalid attachment route",
      ),
    },
    (
      { bindingId, blobId },
      request,
      actor,
    ): Promise<BlobAttachmentDetachResponse> =>
      detachBlobAttachment(runtime, { ...actor, bindingId, blobId, request }),
  );

  return route;
}
