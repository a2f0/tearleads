import {
  getDocumentWriterProjectionOperation,
  operationRoutePath,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type {
  DocumentWriterProjectionWireResponse,
  QueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { DOCUMENT_PROJECTION_ERROR_CODES } from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { ContainerWriterProjectionError } from "../../services/containers/writerProjection";
import {
  DocumentWriterProjectionError,
  getDocumentWriterProjection,
  queryDocumentWriterProjections,
} from "../../services/documents/writerProjection";
import {
  PrincipalHistoryContinuation,
  PrincipalPolicyError,
} from "../../services/principals/shared";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";

interface DocumentWriterProjectionRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

/**
 * A container-level 404 must not become this route's 404: clients treat a
 * document-route 404 as upstream document deletion and answer with a
 * destructive local wipe, so the caller remaps it to 409. The 409 classes
 * carry a code distinguishing a vanished container from a keying conflict so
 * support reports can tell which dependency refused; other statuses (e.g.
 * 403) keep their plain shape.
 */
function containerProjectionErrorBody(error: ContainerWriterProjectionError): {
  code?: string;
  error: string;
} {
  const code =
    error.status === 404
      ? DOCUMENT_PROJECTION_ERROR_CODES.containerUnavailable
      : error.status === 409
        ? DOCUMENT_PROJECTION_ERROR_CODES.containerConflict
        : undefined;
  return code === undefined
    ? { error: error.message }
    : { code, error: error.message };
}

function respondToDocumentProjectionError(
  c: Context<SessionEnv>,
  error: unknown,
): Response {
  if (error instanceof PrincipalHistoryContinuation)
    return c.json(
      {
        code: error.code,
        committed: false,
        progressToken: error.progressToken,
      },
      202,
    );
  if (error instanceof PrincipalPolicyError && error.status !== 500)
    // A missing principal dependency does not mean this object was deleted.
    return c.json(
      { error: error.message },
      error.status === 404 ? 409 : error.status,
    );
  if (error instanceof DocumentWriterProjectionError) {
    return c.json(
      error.code === undefined
        ? { error: error.message }
        : { code: error.code, error: error.message },
      error.status,
    );
  }
  if (error instanceof ContainerWriterProjectionError) {
    return c.json(
      containerProjectionErrorBody(error),
      error.status === 404 ? 409 : error.status,
    );
  }

  throw error;
}

export function createDocumentWriterProjectionRoute({
  requireAuth,
  runtime,
}: DocumentWriterProjectionRouteDeps) {
  const route = new Hono<SessionEnv>();

  route.on(
    queryDocumentWriterProjectionsOperation.method,
    operationRoutePath(queryDocumentWriterProjectionsOperation),
    requireAuth,
    jsonRequestValidator(queryDocumentWriterProjectionsOperation.body),
    async (c) => {
      const session = c.get("session");
      c.header("Cache-Control", "no-store");
      try {
        return c.json<QueryDocumentWriterProjectionsWireResponse>(
          await queryDocumentWriterProjections(runtime, {
            ...c.req.valid("json"),
            userId: session.userId,
          }),
        );
      } catch (error) {
        if (error instanceof PrincipalHistoryContinuation) {
          return c.json(
            {
              code: error.code,
              committed: false,
              progressToken: error.progressToken,
            },
            202,
          );
        }
        throw error;
      }
    },
  );

  route.on(
    getDocumentWriterProjectionOperation.method,
    operationRoutePath(getDocumentWriterProjectionOperation),
    requireAuth,
    pathParamsValidator(getDocumentWriterProjectionOperation.params),
    headersValidator(getDocumentWriterProjectionOperation.headers),
    async (c) => {
      const { documentId } = c.req.valid("param");
      const session = c.get("session");

      c.header("Cache-Control", "no-store");
      try {
        return c.json<DocumentWriterProjectionWireResponse>(
          await getDocumentWriterProjection(runtime, {
            documentId,
            userId: session.userId,
            knownManifests: c.req.valid("header")["x-known-manifests"],
          }),
        );
      } catch (error) {
        return respondToDocumentProjectionError(c, error);
      }
    },
  );

  return route;
}
