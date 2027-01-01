import {
  operationRoutePath,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type { QueryDocumentWriterProjectionsWireResponse } from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { queryDocumentWriterProjections } from "../../services/documents/writerProjection";
import {
  PrincipalHistoryContinuation,
  PrincipalPolicyError,
} from "../../services/principals/shared";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

interface DocumentWriterProjectionRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

function respondToWriterProjectionError(
  c: Context<SessionEnv>,
  error: unknown,
): Response {
  const proofResponse = respondToTransparencyProofError(c, error);
  if (proofResponse) return proofResponse;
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
  if (error instanceof PrincipalPolicyError && error.status === 503) {
    return c.json({ error: error.message }, 503);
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
    headersValidator(queryDocumentWriterProjectionsOperation.headers),
    jsonRequestValidator(queryDocumentWriterProjectionsOperation.body),
    async (c) => {
      const session = c.get("session");
      c.header("Cache-Control", "no-store");
      try {
        return c.json<QueryDocumentWriterProjectionsWireResponse>(
          await queryDocumentWriterProjections(runtime, {
            ...c.req.valid("json"),
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToWriterProjectionError(c, error);
      }
    },
  );

  return route;
}
