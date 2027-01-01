import {
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { Context, Hono, MiddlewareHandler, TypedResponse } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { toPrincipalHistoryPreparationResponse } from "../principals/preparationResponse";
import { respondToTransparencyProofError } from "../transparency/checkpointHeader";
import {
  toOrganizationManagerErrorResponse,
  toOrganizationPresentationErrorResponse,
} from "./shared";

export interface OrgRouteOperation extends Pick<HttpOperation, "path"> {
  readonly method: "DELETE" | "GET" | "POST" | "PUT";
}

type ValidatedMiddleware<TOut extends Record<string, unknown>> =
  MiddlewareHandler<
    SessionEnv,
    string,
    { out: TOut },
    Response | TypedResponse
  >;

async function respondWithMappedErrorJson<T extends object>(
  c: Context<SessionEnv>,
  handle: (sessionUserId: string) => Promise<T>,
  mapError: (c: Context<SessionEnv>, error: unknown) => Response | null,
): Promise<Response> {
  try {
    return c.json<T>(await handle(c.get("session").userId));
  } catch (error) {
    const response = mapError(c, error);
    if (response) {
      return response;
    }
    throw error;
  }
}

export function respondWithOrganizationJson<T extends object>(
  c: Context<SessionEnv>,
  handle: (sessionUserId: string) => Promise<T>,
): Promise<Response> {
  return respondWithMappedErrorJson(c, handle, (_ctx, error) =>
    toOrganizationManagerErrorResponse(error),
  );
}

export function respondWithOrganizationPresentationJson<T extends object>(
  c: Context<SessionEnv>,
  handle: (sessionUserId: string) => Promise<T>,
): Promise<Response> {
  return respondWithMappedErrorJson(c, handle, (_ctx, error) =>
    toOrganizationPresentationErrorResponse(error),
  );
}

export function respondWithOrganizationGroupMutationJson<T extends object>(
  c: Context<SessionEnv>,
  handle: (sessionUserId: string) => Promise<T>,
): Promise<Response> {
  return respondWithMappedErrorJson(
    c,
    handle,
    (ctx, error) =>
      respondToTransparencyProofError(ctx, error) ??
      toPrincipalHistoryPreparationResponse(error) ??
      toOrganizationManagerErrorResponse(error),
  );
}

export function registerOrgParamRoute<TParams>(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: OrgRouteOperation,
  paramsValidator: ValidatedMiddleware<{ param: TParams }>,
  handle: (c: Context<SessionEnv>, params: TParams) => Promise<Response>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    paramsValidator,
    (c) => handle(c, c.req.valid("param")),
  );
}

export function registerOrgJsonParamRoute<TParams, TBody>(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: OrgRouteOperation,
  bodyValidator: ValidatedMiddleware<{ json: TBody }>,
  paramsValidator: ValidatedMiddleware<{ param: TParams }>,
  handle: (
    c: Context<SessionEnv>,
    params: TParams,
    body: TBody,
  ) => Promise<Response>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    bodyValidator,
    paramsValidator,
    (c) => handle(c, c.req.valid("param"), c.req.valid("json")),
  );
}

export function registerOrgParamQueryRoute<TParams, TQuery>(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: OrgRouteOperation,
  paramsValidator: ValidatedMiddleware<{ param: TParams }>,
  queryValidator: ValidatedMiddleware<{ query: TQuery }>,
  handle: (
    c: Context<SessionEnv>,
    params: TParams,
    query: TQuery,
  ) => Promise<Response>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    paramsValidator,
    queryValidator,
    (c) => handle(c, c.req.valid("param"), c.req.valid("query")),
  );
}
