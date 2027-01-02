import type { WebSocketTicketIdentity } from "./wsIdentity";
import { consumeWebSocketTicket } from "./wsTicket";

interface WebSocketUpgrader {
  upgrade(req: Request, options?: { data?: WebSocketTicketIdentity }): boolean;
}

/**
 * Authenticate and perform a websocket upgrade. The handshake must carry a
 * single-use `ticket` query param returned by `POST /auth/verify` or minted by
 * `POST /auth/ws-ticket`; it is consumed atomically here. A missing/expired/already-used ticket is rejected
 * before the upgrade, and the resolved identity is bound to the socket via
 * `ws.data` for later scoped routing. The consumer is injectable so the auth
 * gate is unit-testable without a live Bun socket.
 */
export async function resolveWebSocketUpgrade(
  req: Request,
  server: WebSocketUpgrader,
  consume: (
    ticket: string,
  ) => Promise<WebSocketTicketIdentity | null> = consumeWebSocketTicket,
): Promise<Response | undefined> {
  // Fall back to a base so a relative req.url (mock/test envs) parses instead
  // of throwing; the base is ignored for the absolute URLs Bun provides.
  const url = new URL(req.url, "http://localhost");
  if (url.pathname !== "/events") {
    return new Response("WebSocket endpoint not found", { status: 404 });
  }

  const ticket = url.searchParams.get("ticket") ?? "";
  const identity = await consume(ticket);
  if (!identity) {
    return new Response("WebSocket ticket required", { status: 401 });
  }

  if (server.upgrade(req, { data: identity })) {
    return undefined;
  }
  return new Response("WebSocket upgrade failed", { status: 400 });
}
