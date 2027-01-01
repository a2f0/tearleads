import {
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import { isUuidV4String } from "@tearleads/validators/util";
import {
  type Context,
  Hono,
  type MiddlewareHandler,
  type TypedResponse,
} from "hono";
import { readRequestIpAddress } from "../../middleware/requestIp";
import type { SessionEnv, UserSessionSummary } from "../../middleware/session";
import {
  formatRootAuditFilter,
  recordRootAuditEvent,
} from "../../services/root/audit";
import type { ApiServiceRuntime } from "../../services/runtime";
import { pathParamsValidator } from "../../validators/pathParams";
import type { SafeParseSchema } from "../../validators/schema";
import { respondToStatusError, type StatusErrorClass } from "../errorResponse";

type RootAuditEventInput = Parameters<typeof recordRootAuditEvent>[1];

type RootAuditDetails = Pick<
  RootAuditEventInput,
  "targetOrganizationId" | "targetUserId"
> & { readonly filters?: Readonly<Record<string, string | undefined>> };

interface RootRouteOperation extends Pick<HttpOperation, "path"> {
  readonly id: RootAuditEventInput["action"];
  readonly method: "DELETE" | "GET" | "POST" | "PUT";
}

type RootValidatedMiddleware<TOut extends Record<string, unknown>> =
  MiddlewareHandler<
    SessionEnv,
    string,
    { out: TOut },
    Response | TypedResponse
  >;

export interface RootRouterDeps {
  readonly destroyUserSession: (input: {
    sessionId: string;
    userId: string;
  }) => Promise<boolean>;
  readonly listUserSessions: (input: {
    currentToken: string;
    userId: string;
  }) => Promise<UserSessionSummary[]>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  /** Runs after `requireAuth`; admits only operator organization administrators. */
  readonly requireRoot: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

/**
 * Records the operator's request before a root handler reads anything. It
 * throws when the row cannot be written, which the handler lets reach the 500
 * handler, so an unrecorded lookup is never served.
 */
async function auditRootRequest(
  c: Context<SessionEnv>,
  runtime: ApiServiceRuntime,
  event: RootAuditDetails & Pick<RootAuditEventInput, "action">,
): Promise<void> {
  await recordRootAuditEvent(runtime, {
    action: event.action,
    actorUserId: c.get("session").userId,
    filter: formatRootAuditFilter(event.filters ?? {}),
    sourceIpAddress: readRequestIpAddress(c),
    targetOrganizationId: event.targetOrganizationId,
    targetUserId: event.targetUserId,
  });
}

async function respondToRootRequest<TResponse extends object>(
  c: Context<SessionEnv>,
  runtime: ApiServiceRuntime,
  action: RootAuditEventInput["action"],
  errorClass: StatusErrorClass | undefined,
  audit: () => RootAuditDetails | Promise<RootAuditDetails>,
  handle: () => Promise<TResponse>,
): Promise<Response> {
  try {
    const details = await audit();
    await auditRootRequest(c, runtime, { action, ...details });
    return c.json<TResponse>(await handle());
  } catch (error) {
    if (errorClass) {
      return respondToStatusError(c, error, errorClass);
    }
    throw error;
  }
}

interface RootOrgParamOperation extends RootRouteOperation {
  readonly params: SafeParseSchema<{ readonly organizationId: string }>;
}

interface RootUserParamOperation extends RootRouteOperation {
  readonly params: SafeParseSchema<{ readonly userId: string }>;
}

type RootBuilderDeps = Pick<
  RootRouterDeps,
  "requireAuth" | "requireRoot" | "runtime"
>;

class RootRouteBuilder {
  readonly route = new Hono<SessionEnv>();

  constructor(
    private readonly deps: RootBuilderDeps,
    private readonly defaultErrorClass?: StatusErrorClass,
  ) {}

  private reply<TResponse extends object>(
    c: Context<SessionEnv>,
    action: RootAuditEventInput["action"],
    audit: () => RootAuditDetails | Promise<RootAuditDetails>,
    handle: () => Promise<TResponse>,
    errorClass: StatusErrorClass | undefined = this.defaultErrorClass,
  ): Promise<Response> {
    return respondToRootRequest(
      c,
      this.deps.runtime,
      action,
      errorClass,
      audit,
      handle,
    );
  }

  on<TResponse extends object>(
    operation: RootRouteOperation,
    handle: () => Promise<TResponse>,
    options?: {
      readonly audit?: () => RootAuditDetails | Promise<RootAuditDetails>;
      readonly errorClass?: StatusErrorClass | undefined;
    },
  ): void {
    const errorClass =
      options && "errorClass" in options
        ? options.errorClass
        : this.defaultErrorClass;
    this.route.on(
      operation.method,
      operationRoutePath(operation),
      this.deps.requireAuth,
      this.deps.requireRoot,
      (c) =>
        this.reply(
          c,
          operation.id,
          () => options?.audit?.() ?? {},
          handle,
          errorClass,
        ),
    );
  }

  onParam<TParams, TResponse extends object>(
    operation: RootRouteOperation,
    paramsValidator: RootValidatedMiddleware<{ param: TParams }>,
    audit: (params: TParams) => RootAuditDetails | Promise<RootAuditDetails>,
    handle: (params: TParams) => Promise<TResponse>,
  ): void {
    this.route.on(
      operation.method,
      operationRoutePath(operation),
      this.deps.requireAuth,
      this.deps.requireRoot,
      paramsValidator,
      (c) => {
        const params = c.req.valid("param");
        return this.reply(
          c,
          operation.id,
          () => audit(params),
          () => handle(params),
        );
      },
    );
  }

  onParamQuery<TParams, TQuery, TResponse extends object>(
    operation: RootRouteOperation,
    paramsValidator: RootValidatedMiddleware<{ param: TParams }>,
    queryValidator: RootValidatedMiddleware<{ query: TQuery }>,
    audit: (
      params: TParams,
      query: TQuery,
    ) => RootAuditDetails | Promise<RootAuditDetails>,
    handle: (params: TParams, query: TQuery) => Promise<TResponse>,
  ): void {
    this.route.on(
      operation.method,
      operationRoutePath(operation),
      this.deps.requireAuth,
      this.deps.requireRoot,
      paramsValidator,
      queryValidator,
      (c) => {
        const params = c.req.valid("param");
        const query = c.req.valid("query");
        return this.reply(
          c,
          operation.id,
          () => audit(params, query),
          () => handle(params, query),
        );
      },
    );
  }

  onQuery<TQuery, TResponse extends object>(
    operation: RootRouteOperation,
    queryValidator: RootValidatedMiddleware<{ query: TQuery }>,
    audit: (query: TQuery) => RootAuditDetails | Promise<RootAuditDetails>,
    handle: (query: TQuery) => Promise<TResponse>,
  ): void {
    this.route.on(
      operation.method,
      operationRoutePath(operation),
      this.deps.requireAuth,
      this.deps.requireRoot,
      queryValidator,
      (c) => {
        const query = c.req.valid("query");
        return this.reply(
          c,
          operation.id,
          () => audit(query),
          () => handle(query),
        );
      },
    );
  }

  onOrganizationParam<TResponse extends object>(
    operation: RootOrgParamOperation,
    handle: (organizationId: string) => Promise<TResponse>,
  ): void {
    this.onParam(
      operation,
      pathParamsValidator(operation.params, "Invalid organizationId"),
      ({ organizationId }) => ({ targetOrganizationId: organizationId }),
      ({ organizationId }) => handle(organizationId),
    );
  }

  onOrganizationParamQuery<TQuery, TResponse extends object>(
    operation: RootOrgParamOperation,
    queryValidator: RootValidatedMiddleware<{ query: TQuery }>,
    handle: (organizationId: string, query: TQuery) => Promise<TResponse>,
  ): void {
    this.onParamQuery(
      operation,
      pathParamsValidator(operation.params, "Invalid organizationId"),
      queryValidator,
      ({ organizationId }) => ({ targetOrganizationId: organizationId }),
      ({ organizationId }, query) => handle(organizationId, query),
    );
  }

  onUserParam<TResponse extends object>(
    operation: RootUserParamOperation,
    handle: (userId: string) => Promise<TResponse>,
  ): void {
    this.onParam(
      operation,
      pathParamsValidator(operation.params, "Invalid userId"),
      ({ userId }) => ({ targetUserId: userId }),
      ({ userId }) => handle(userId),
    );
  }
}

export function createRootRouteBuilder(
  deps: RootBuilderDeps,
  defaultErrorClass?: StatusErrorClass,
): RootRouteBuilder {
  return new RootRouteBuilder(deps, defaultErrorClass);
}

/**
 * Organization listings match `search` against the exact organization ID (names
 * are encrypted), so a search naming one is a lookup of that organization and
 * also lands in its audit trail.
 */
export function organizationSearchAudit(search: string | undefined): Pick<
  RootAuditEventInput,
  "targetOrganizationId"
> & {
  readonly filters: { readonly search: string | undefined };
} {
  const normalized = search?.trim().toLowerCase();
  return {
    filters: { search: normalized },
    targetOrganizationId:
      normalized !== undefined && isUuidV4String(normalized)
        ? normalized
        : undefined,
  };
}
