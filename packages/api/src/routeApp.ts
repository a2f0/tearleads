import {
  apiVersionHeaderName,
  operationRequestHeaderNames,
  operationResponseHeaderNames,
  protocolOperations,
} from "@tearleads/validators/operation";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { readApiPublicOrigin } from "./apiPublicOrigin";
import { readBillingReturnOrigins } from "./billing/returnOrigins";
import { type ApiCorsOrigins, readApiCorsOrigins } from "./corsOrigins";
import {
  createApiVersionMiddleware,
  readApiBuildVersion,
} from "./diagnostics/apiVersion";
import { createApiErrorHandler } from "./diagnostics/errorHandler";
import { reportBackgroundFailure } from "./diagnostics/reportBackgroundFailure";
import {
  createRequestCostMiddleware,
  readApiRequestCostLog,
  serverTimingHeaderName,
} from "./diagnostics/requestCost";
import type { SessionEnv } from "./middleware/session";
import type { PublishedRealtimeEvent } from "./realtime/publishedRealtimeEvents";
import {
  productionRouteAppOverrides,
  type ResolvedRouteAppDeps,
  type RouteAppOverrides,
  resolveRouteAppDeps,
} from "./routeAppDeps";
import { createAuthRouter } from "./routes/auth";
import { createBillingRouter } from "./routes/billing";
import { createBlobsRouter } from "./routes/blobs";
import { createContainersRouter } from "./routes/containers";
import { createDocumentsRouter } from "./routes/documents";
import { createHealthRoute } from "./routes/health";
import { createOrganizationsRouter } from "./routes/organizations";
import { createOrganizationMembershipsRoute } from "./routes/organizations/memberships";
import { createPrincipalPolicyRoute } from "./routes/principals/policy";
import { createRootRouter } from "./routes/root";
import { createTransparencyRouter } from "./routes/transparency";
import {
  publishOrganizationReadModelChanged,
  resolveCommittedOrganizationReadModelChanges,
} from "./services/organizations/readModelNotifications";
import type { ApiServiceRuntime } from "./services/runtime";
import { collectOrganizationReadModelChanges } from "./workflows/organizations/readModelChanges";
import { withActiveTransparencyLogId } from "./workflows/transparency/activeLog";

interface RouteAppOptions {
  /** The build stamped on every response; null omits the header. */
  readonly apiVersion?: number | null | undefined;
  readonly corsOrigins?: ApiCorsOrigins | undefined;
  readonly billingReturnOrigins?: readonly string[] | undefined;
  /** The origin login challenges must be signed for; see `apiPublicOrigin`. */
  readonly publicOrigin?: string | null | undefined;
  /** Log one cost line per request; see `diagnostics/requestCost`. */
  readonly requestCostLog?: boolean | undefined;
}

const API_CORS_ALLOW_HEADERS = [
  "Authorization",
  "Content-Type",
  ...new Set(protocolOperations.flatMap(operationRequestHeaderNames)),
];
const API_CORS_EXPOSE_HEADERS = [
  apiVersionHeaderName,
  serverTimingHeaderName,
  ...new Set(
    protocolOperations.flatMap((operation) =>
      operationResponseHeaderNames(operation),
    ),
  ),
];
const API_CORS_ALLOW_METHODS = [
  "DELETE",
  "GET",
  "HEAD",
  "OPTIONS",
  "PATCH",
  "POST",
  "PUT",
];
const API_CORS_MAX_AGE_SECONDS = 86400;

function createApiCorsMiddleware(origins: ApiCorsOrigins) {
  return cors({
    allowHeaders: API_CORS_ALLOW_HEADERS,
    allowMethods: API_CORS_ALLOW_METHODS,
    exposeHeaders: API_CORS_EXPOSE_HEADERS,
    maxAge: API_CORS_MAX_AGE_SECONDS,
    origin: origins === "*" ? "*" : [...origins],
  });
}

function createTransparencyLogScopeMiddleware(
  runtime: ApiServiceRuntime,
): MiddlewareHandler<SessionEnv> {
  return async (_c, next) => {
    if (runtime.transparencyLogId === undefined) {
      await next();
      return;
    }
    await withActiveTransparencyLogId(runtime.transparencyLogId, () => next());
  };
}

function createReadModelHintMiddleware(
  publish: (event: PublishedRealtimeEvent) => Promise<void>,
  runtime: ApiServiceRuntime,
): MiddlewareHandler<SessionEnv> {
  return async (c, next) => {
    const { observedChanges } = await collectOrganizationReadModelChanges(
      async () => {
        await next();
      },
    );
    if (observedChanges.length === 0) {
      return;
    }
    if (!c.get("session")) {
      // Unauthenticated provisioning has no connected session to wake yet.
      return;
    }
    let committedChanges: Awaited<
      ReturnType<typeof resolveCommittedOrganizationReadModelChanges>
    >;
    try {
      committedChanges = await resolveCommittedOrganizationReadModelChanges({
        observedChanges,
        runtime,
      });
    } catch (error) {
      // Realtime is a lossy wake-up. The feed remains authoritative, so a
      // verification failure must not change the HTTP response.
      console.error(
        "Failed to verify organization read-model notifications:",
        error,
      );
      reportBackgroundFailure(error, "realtime.verify");
      return;
    }
    await Promise.all(
      committedChanges.map((change) =>
        publishOrganizationReadModelChanged({ change, publish }),
      ),
    );
  };
}

/**
 * Hono's `.request()` test helper bypasses the HTTP transport that supplies a
 * Content-Length for string bodies. Mirror that transport behavior for
 * in-process route tests while leaving prebuilt Request objects untouched so
 * missing-length boundary cases can still be exercised explicitly.
 */
function installInProcessStringBodyLength(app: Hono<SessionEnv>): void {
  const request = app.request.bind(app);
  app.request = (input, requestInit, env, executionContext) => {
    if (input instanceof Request || typeof requestInit?.body !== "string") {
      return request(input, requestInit, env, executionContext);
    }
    const headers = new Headers(requestInit.headers);
    if (!headers.has("Content-Length")) {
      headers.set(
        "Content-Length",
        new TextEncoder().encode(requestInit.body).byteLength.toString(),
      );
    }
    return request(input, { ...requestInit, headers }, env, executionContext);
  };
}

function createApiRouteApp(): Hono<SessionEnv> {
  const app = new Hono<SessionEnv>();
  installInProcessStringBodyLength(app);
  return app;
}

function mountRouters(
  routeApp: Hono<SessionEnv>,
  deps: ResolvedRouteAppDeps,
  billingReturnOrigins: readonly string[],
  publicOrigin: string | null,
): void {
  routeApp.route("/", createAuthRouter({ ...deps, publicOrigin }));
  routeApp.route(
    "/",
    createContainersRouter({
      publish: deps.publish,
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
    }),
  );
  routeApp.route(
    "/",
    createBlobsRouter({
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
    }),
  );
  routeApp.route(
    "/",
    createDocumentsRouter({
      publish: deps.publish,
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
    }),
  );
  routeApp.route("/", createHealthRoute());
  routeApp.route(
    "/",
    createBillingRouter({
      billingReturnOrigins,
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
    }),
  );
  routeApp.route(
    "/",
    createOrganizationsRouter({
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
      sessions: {
        destroyUserSession: deps.destroyUserSession,
        listUserSessions: deps.listUserSessions,
      },
    }),
  );
  routeApp.route(
    "/",
    createOrganizationMembershipsRoute({
      publish: deps.publish,
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
    }),
  );
  routeApp.route(
    "/",
    createPrincipalPolicyRoute({
      publish: deps.publish,
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
      sessions: {
        destroyUserSession: deps.destroyUserSession,
        listUserSessions: deps.listUserSessions,
      },
    }),
  );
  routeApp.route(
    "/",
    createRootRouter({
      destroyUserSession: deps.destroyUserSession,
      listUserSessions: deps.listUserSessions,
      requireAuth: deps.requireAuth,
      requireRoot: deps.requireRoot,
      runtime: deps.runtime,
    }),
  );
  routeApp.route(
    "/",
    createTransparencyRouter({
      requireAuth: deps.requireAuth,
      runtime: deps.runtime,
    }),
  );
}

export function createRouteApp(
  overrides: RouteAppOverrides,
  options: RouteAppOptions = {},
) {
  const deps = resolveRouteAppDeps(overrides);
  const routeApp = createApiRouteApp();

  const corsOrigins = options.corsOrigins ?? readApiCorsOrigins();
  // Ahead of CORS, which answers preflights without calling later middleware.
  const apiVersion =
    options.apiVersion === undefined
      ? readApiBuildVersion()
      : options.apiVersion;
  if (apiVersion !== null) {
    routeApp.use("*", createApiVersionMiddleware(apiVersion));
  }
  routeApp.use("*", createApiCorsMiddleware(corsOrigins));
  // Inside CORS, so answered preflights are neither timed nor logged; outside
  // the read-model hints, whose verification queries belong to the request.
  routeApp.use(
    "*",
    createRequestCostMiddleware({
      log: options.requestCostLog ?? readApiRequestCostLog(),
    }),
  );
  routeApp.use("*", createTransparencyLogScopeMiddleware(deps.runtime));
  routeApp.use("*", createReadModelHintMiddleware(deps.publish, deps.runtime));

  mountRouters(
    routeApp,
    deps,
    options.billingReturnOrigins ?? readBillingReturnOrigins(),
    options.publicOrigin === undefined
      ? readApiPublicOrigin()
      : options.publicOrigin,
  );

  routeApp.onError(createApiErrorHandler());

  return routeApp;
}

export const routeApp = createRouteApp(productionRouteAppOverrides);
