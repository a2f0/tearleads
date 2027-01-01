import {
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { Context, Hono, MiddlewareHandler, TypedResponse } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { headersValidator } from "../../validators/headers";
import { pathParamsValidator } from "../../validators/pathParams";
import type { SafeParseSchema } from "../../validators/schema";
import { readKnownTransparencyCheckpoints } from "../transparency/checkpointHeader";

type KnownCheckpointsHeaders = Parameters<
  typeof readKnownTransparencyCheckpoints
>[0];

interface DocumentHeadersOperation extends Pick<HttpOperation, "path"> {
  readonly headers: SafeParseSchema<KnownCheckpointsHeaders>;
  readonly method: "GET" | "POST";
}

interface DocumentParamOperation extends DocumentHeadersOperation {
  readonly params: SafeParseSchema<{ readonly documentId: string }>;
}

type DocumentValidatedMiddleware<TOut extends Record<string, unknown>> =
  MiddlewareHandler<
    SessionEnv,
    string,
    { out: TOut },
    Response | TypedResponse
  >;

export interface DocumentParamRequest {
  readonly documentId: string;
  readonly knownCheckpoints: KnownTransparencyCheckpoints | undefined;
}

export function registerDocumentParamRoute(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: DocumentParamOperation,
  handle: (
    c: Context<SessionEnv>,
    request: DocumentParamRequest,
  ) => Promise<Response>,
  paramErrorMessage?: string,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    headersValidator(operation.headers),
    pathParamsValidator(operation.params, paramErrorMessage),
    (c) =>
      handle(c, {
        documentId: c.req.valid("param").documentId,
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
      }),
  );
}

export function registerDocumentParamQueryRoute<TQuery>(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: DocumentParamOperation,
  queryValidator: DocumentValidatedMiddleware<{ query: TQuery }>,
  handle: (
    c: Context<SessionEnv>,
    request: DocumentParamRequest & { readonly query: TQuery },
  ) => Promise<Response>,
  paramErrorMessage?: string,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    headersValidator(operation.headers),
    pathParamsValidator(operation.params, paramErrorMessage),
    queryValidator,
    (c) =>
      handle(c, {
        documentId: c.req.valid("param").documentId,
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
        query: c.req.valid("query"),
      }),
  );
}

export function registerDocumentParamBodyRoute<TBody>(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: DocumentParamOperation,
  bodyValidator: DocumentValidatedMiddleware<{ json: TBody }>,
  handle: (
    c: Context<SessionEnv>,
    request: DocumentParamRequest & { readonly body: TBody },
  ) => Promise<Response>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    headersValidator(operation.headers),
    pathParamsValidator(operation.params),
    bodyValidator,
    (c) =>
      handle(c, {
        body: c.req.valid("json"),
        documentId: c.req.valid("param").documentId,
        knownCheckpoints: readKnownTransparencyCheckpoints(
          c.req.valid("header"),
        ),
      }),
  );
}
