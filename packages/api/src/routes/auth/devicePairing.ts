import {
  cancelDevicePairingOperation,
  completeDevicePairingOperation,
  createDevicePairingOperation,
  devicePairingWireHeaderKeys,
  getDevicePairingOperation,
  getDevicePairingStatusOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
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
import { respondToStatusError } from "../errorResponse";

interface DevicePairingRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

type DevicePairingRouteEnv = SessionEnv & {
  Bindings: RouteRequestBindings;
};

async function answer(
  c: Context<DevicePairingRouteEnv>,
  work: () => Promise<object>,
): Promise<Response> {
  try {
    c.header("Cache-Control", "private, no-store");
    return c.json(await work());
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
      answer(c, () =>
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
      answer(c, () =>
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
      answer(c, () =>
        completeDevicePairing(
          runtime,
          c.get("session").userId,
          c.req.valid("param").pairingId,
          c.req.valid("json"),
        ),
      ),
  );

  route.on(
    getDevicePairingStatusOperation.method,
    operationRoutePath(getDevicePairingStatusOperation),
    pathParamsValidator(getDevicePairingStatusOperation.params),
    headersValidator(getDevicePairingStatusOperation.headers),
    (c) =>
      answer(c, () =>
        getDevicePairingStatus(
          runtime,
          c.req.valid("param").pairingId,
          c.req.valid("header")[devicePairingWireHeaderKeys.statusToken],
        ),
      ),
  );

  route.on(
    cancelDevicePairingOperation.method,
    operationRoutePath(cancelDevicePairingOperation),
    pathParamsValidator(cancelDevicePairingOperation.params),
    headersValidator(cancelDevicePairingOperation.headers),
    (c) =>
      answer(c, () =>
        cancelDevicePairing(
          runtime,
          c.req.valid("param").pairingId,
          c.req.valid("header")[devicePairingWireHeaderKeys.statusToken],
        ),
      ),
  );

  return route;
}
