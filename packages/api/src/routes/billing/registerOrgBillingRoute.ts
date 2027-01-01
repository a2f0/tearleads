import {
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { Context, Hono, MiddlewareHandler, TypedResponse } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { pathParamsValidator } from "../../validators/pathParams";
import type { SafeParseSchema } from "../../validators/schema";

export interface OrgBillingRouteOperation extends Pick<HttpOperation, "path"> {
  readonly method: "GET" | "POST";
  readonly params: SafeParseSchema<{ readonly organizationId: string }>;
}

export function registerOrgBillingRoute(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: OrgBillingRouteOperation,
  handle: (c: Context<SessionEnv>, organizationId: string) => Promise<Response>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    pathParamsValidator(operation.params, "Invalid organizationId"),
    (c) => handle(c, c.req.valid("param").organizationId),
  );
}

export function registerOrgBillingBodyRoute<TBody>(
  route: Hono<SessionEnv>,
  requireAuth: MiddlewareHandler<SessionEnv>,
  operation: OrgBillingRouteOperation,
  bodyValidator: MiddlewareHandler<
    SessionEnv,
    string,
    { out: { json: TBody } },
    Response | TypedResponse
  >,
  handle: (
    c: Context<SessionEnv>,
    organizationId: string,
    body: TBody,
  ) => Promise<Response>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    requireAuth,
    bodyValidator,
    pathParamsValidator(operation.params, "Invalid organizationId"),
    (c) => handle(c, c.req.valid("param").organizationId, c.req.valid("json")),
  );
}
