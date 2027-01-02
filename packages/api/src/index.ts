import {
  getDefaultApiDatabaseKind,
  initializeApiDatabase,
} from "@tearleads/api-shared/postgres";
import { MAX_UPLOAD_PART_BYTES } from "./adapters/blobObjectStore";
import { apiPublicOriginFallbackWarning } from "./apiPublicOrigin";
import { captureApiError } from "./diagnostics/sentry";
import { createRequestLifetimeBindings } from "./middleware/requestLifetime";
import type { RouteRequestBindings } from "./middleware/session";
import { createRealtimeGateway } from "./realtime/realtimeGateway";
import { resolveWebSocketUpgrade } from "./realtime/websocketUpgrade";
import type { WebSocketTicketIdentity } from "./realtime/wsIdentity";
import { routeApp } from "./routeApp";

const defaultDatabaseKind = getDefaultApiDatabaseKind();
if (defaultDatabaseKind === "memory") {
  await initializeApiDatabase();
}

const publicOriginWarning = apiPublicOriginFallbackWarning();
if (publicOriginWarning !== null) {
  console.warn(publicOriginWarning);
}

// This Bun entry is the local development server; deployed tiers run the
// Worker entry (worker/index.ts). The realtime gateway is the second half of
// this composition root: build it once here, alongside the HTTP app, and
// subscribe it to the in-process bus explicitly. Constructing it is side-effect
// free; start() is what subscribes.
const realtimeGateway = createRealtimeGateway();
realtimeGateway.start();

interface ApiServer {
  timeout(req: Request, seconds: number): void;
  requestIP(req: Request): { address: string } | null;
  upgrade(req: Request, options?: { data?: WebSocketTicketIdentity }): boolean;
}

export function createRouteRequestBindings(
  req: Request,
  server: Pick<ApiServer, "requestIP">,
): RouteRequestBindings {
  try {
    const address = server.requestIP(req)?.address;
    return address ? { directClientIp: address } : {};
  } catch {
    return {};
  }
}

const LOOPBACK_API_HOSTS = new Set(["127.0.0.1"]);

export function resolveApiHost(configuredHost?: string): string {
  const host = configuredHost ?? "127.0.0.1";
  if (!LOOPBACK_API_HOSTS.has(host)) {
    throw new Error(
      "API_HOST must be loopback-only; this is the local development server",
    );
  }
  return host;
}

const { API_HOST, API_PORT = "3001" } = process.env;

const server = {
  // Nothing in front of this listener rejects chunked or headerless bodies
  // before Bun buffers them (the Worker entry does that for deployed tiers),
  // so never expose this upload-capable development server to the network.
  hostname: resolveApiHost(API_HOST),
  port: Number(API_PORT),
  // Bound every request body on the local development server to the same
  // ceiling as the Worker entry so oversized requests fail with 413 before a
  // handler buffers them.
  maxRequestBodySize: MAX_UPLOAD_PART_BYTES,
  fetch(
    req: Request,
    server: ApiServer,
  ): Response | Promise<Response | undefined> {
    if (req.headers.get("upgrade") === "websocket") {
      return resolveWebSocketUpgrade(req, server).catch((error: unknown) => {
        captureApiError(error, "websocket-error");
        return new Response("Internal Server Error", { status: 500 });
      });
    }
    return routeApp.fetch(req, {
      ...createRouteRequestBindings(req, server),
      ...createRequestLifetimeBindings(req, server),
    });
  },
  websocket: realtimeGateway.websocket,
};
export default server;
