import {
  cancelDevicePairingOperation,
  completeDevicePairingOperation,
  createDevicePairingOperation,
  devicePairingWireHeaderKeys,
  getDevicePairingOperation,
  getDevicePairingStatusOperation,
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  CancelDevicePairingResponse,
  CompleteDevicePairingResponse,
  CreateDevicePairingResponse,
  DevicePairingStatusResponse,
  GetDevicePairingResponse,
} from "@tearleads/validators/response";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import {
  normalizeRequestIpAddress,
  type RouteRequestBindings,
} from "../../middleware/requestIp";
import type { SessionEnv } from "../../middleware/session";
import {
  cancelDevicePairing,
  completeDevicePairing,
  createDevicePairing,
  DevicePairingError,
  getDevicePairing,
  getDevicePairingStatus,
} from "../../services/auth/devicePairing";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import type { SafeParseSchema } from "../../validators/schema";
import { respondToStatusError } from "../errorResponse";

interface DevicePairingRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

type DevicePairingRouteEnv = SessionEnv & {
  Bindings: RouteRequestBindings;
};

interface StatusTokenPairingOperation extends Pick<HttpOperation, "path"> {
  readonly headers: SafeParseSchema<{
    readonly [devicePairingWireHeaderKeys.statusToken]: string;
  }>;
  readonly method: "DELETE" | "GET";
  readonly params: SafeParseSchema<{ readonly pairingId: string }>;
}

async function answer<T extends object>(
  c: Context<DevicePairingRouteEnv>,
  work: () => Promise<T>,
): Promise<Response> {
  try {
    c.header("Cache-Control", "private, no-store");
    return c.json<T>(await work());
  } catch (error) {
    return respondToStatusError(c, error, DevicePairingError);
  }
}

function trustedRateLimitIp(c: Context<DevicePairingRouteEnv>): string | null {
  // Use only edge-injected Cloudflare IP or the direct socket address for
  // rate limiting so clients cannot spoof X-Forwarded-For / X-Real-IP.
  return (
    normalizeRequestIpAddress(c.req.header("cf-connecting-ip")) ??
    normalizeRequestIpAddress(c.env?.directClientIp)
  );
}

function registerStatusTokenRoute<T extends object>(
  route: Hono<DevicePairingRouteEnv>,
  operation: StatusTokenPairingOperation,
  handle: (pairingId: string, statusToken: string) => Promise<T>,
): void {
  route.on(
    operation.method,
    operationRoutePath(operation),
    pathParamsValidator(operation.params),
    headersValidator(operation.headers),
    (c) =>
      answer<T>(c, () =>
        handle(
          c.req.valid("param").pairingId,
          c.req.valid("header")[devicePairingWireHeaderKeys.statusToken],
        ),
      ),
  );
}

/** Short-lived, single-use public-key device pairing rendezvous routes. */
export function createDevicePairingRoute({
  requireAuth,
  runtime,
}: DevicePairingRouteDeps) {
  const route = new Hono<DevicePairingRouteEnv>();

  route.on(
    createDevicePairingOperation.method,
    operationRoutePath(createDevicePairingOperation),
    jsonRequestValidator(createDevicePairingOperation.body),
    (c) =>
      answer<CreateDevicePairingResponse>(c, () =>
        createDevicePairing(
          runtime,
          c.req.valid("json"),
          trustedRateLimitIp(c),
        ),
      ),
  );

  route.on(
    getDevicePairingOperation.method,
    operationRoutePath(getDevicePairingOperation),
    requireAuth,
    pathParamsValidator(getDevicePairingOperation.params),
    (c) =>
      answer<GetDevicePairingResponse>(c, () =>
        getDevicePairing(runtime, c.req.valid("param").pairingId),
      ),
  );

  route.on(
    completeDevicePairingOperation.method,
    operationRoutePath(completeDevicePairingOperation),
    requireAuth,
    pathParamsValidator(completeDevicePairingOperation.params),
    jsonRequestValidator(completeDevicePairingOperation.body),
    (c) =>
      answer<CompleteDevicePairingResponse>(c, () =>
        completeDevicePairing(
          runtime,
          c.get("session").userId,
          c.req.valid("param").pairingId,
          c.req.valid("json"),
        ),
      ),
  );

  registerStatusTokenRoute<DevicePairingStatusResponse>(
    route,
    getDevicePairingStatusOperation,
    (pairingId, statusToken) =>
      getDevicePairingStatus(runtime, pairingId, statusToken),
  );

  registerStatusTokenRoute<CancelDevicePairingResponse>(
    route,
    cancelDevicePairingOperation,
    (pairingId, statusToken) =>
      cancelDevicePairing(runtime, pairingId, statusToken),
  );

  return route;
}
