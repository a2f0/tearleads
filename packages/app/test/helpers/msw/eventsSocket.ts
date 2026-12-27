import { ws } from "msw";
import { appTestRuntimeModuleUrl } from "./apiModuleUrls";
import { createMswEventRouter, type MswSocketClient } from "./eventRouter";

export const wsUrl = "ws://localhost:3002";

const eventsSocket = ws.link(wsUrl);
// Resolve the client's one-time ?ticket= through the same module-level store
// used by the proxied API; ticket minting already authenticated the session.
export const eventRouter = createMswEventRouter({
  // The hub's own read: the acknowledgement's revision comes from the same
  // service function, against the same database, as the proxied list route.
  readOrganizationMembershipsRevision: async (userId) => {
    const { db, readOrganizationMembershipsRevision } = (await import(
      appTestRuntimeModuleUrl
    )) as {
      db: unknown;
      readOrganizationMembershipsRevision: (
        db: unknown,
        userId: string,
      ) => Promise<string>;
    };
    return readOrganizationMembershipsRevision(db, userId);
  },
  readOrganizationReadModelCursor: async (organizationId) => {
    const { db, readOrganizationReadModelCursor } = (await import(
      appTestRuntimeModuleUrl
    )) as {
      db: unknown;
      readOrganizationReadModelCursor: (
        db: unknown,
        organizationId: string,
      ) => Promise<string | undefined>;
    };
    return readOrganizationReadModelCursor(db, organizationId);
  },
  resolveTicketIdentity: async (ticket) => {
    const { createWebSocketTicketConsumer } = (await import(
      appTestRuntimeModuleUrl
    )) as {
      createWebSocketTicketConsumer: (
        validateSession: (identity: {
          sessionId: string;
          userId: string;
        }) => Promise<boolean>,
      ) => (
        ticket: string,
      ) => Promise<{ sessionId: string; userId: string } | null>;
    };
    return createWebSocketTicketConsumer(async () => true)(ticket);
  },
});

export interface DeliveredMswSocketEvent {
  readonly bytes: number;
  readonly type: string;
}

const deliveredSocketEvents: DeliveredMswSocketEvent[] = [];

export function listDeliveredSocketEvents(): readonly DeliveredMswSocketEvent[] {
  return [...deliveredSocketEvents];
}

export function clearDeliveredSocketEvents(): void {
  deliveredSocketEvents.length = 0;
}

function recordDeliveredSocketFrame(data: string): void {
  let type = "unknown";
  try {
    const parsed: unknown = JSON.parse(data);
    if (typeof parsed === "object" && parsed !== null) {
      const rawType: unknown = Reflect.get(parsed, "type");
      if (typeof rawType === "string" && rawType.length > 0) type = rawType;
    }
  } catch {
    // Keep "unknown" for non-JSON frames.
  }
  deliveredSocketEvents.push({
    type,
    bytes: Buffer.byteLength(data, "utf8"),
  });
}

function recordingDeliveredEvents(client: MswSocketClient): MswSocketClient {
  const recorded: MswSocketClient = {
    send: (data: string) => {
      client.send(data);
      recordDeliveredSocketFrame(data);
    },
  };
  if (client.addEventListener) {
    recorded.addEventListener = client.addEventListener.bind(client);
  }
  if (client.url) recorded.url = client.url;
  return recorded;
}

// The in-process router acknowledges an interest declaration at once, while
// a remote hub answers a round trip later. A canary that orders work against
// the acknowledgement delays it to the latency it models.
let interestAcknowledgementDelayMs = 0;

/** Delays the container-interest acknowledgements of sockets opened next. */
export function delayInterestAcknowledgements(delayMs: number): void {
  interestAcknowledgementDelayMs = delayMs;
}

function delayingAcknowledgements(client: MswSocketClient): MswSocketClient {
  const delayMs = interestAcknowledgementDelayMs;
  if (delayMs === 0) return client;
  const send = (data: string) => {
    if (!data.includes('"known_containers_ack"')) return client.send(data);
    setTimeout(() => {
      try {
        client.send(data);
      } catch {
        // The socket closed meanwhile: nothing is waiting for the answer.
      }
    }, delayMs);
  };
  const delaying: MswSocketClient = { send };
  if (client.addEventListener) {
    delaying.addEventListener = client.addEventListener.bind(client);
  }
  if (client.url) delaying.url = client.url;
  return delaying;
}

interface ClosableConnection {
  close: (code?: number, reason?: string) => void;
}

function isClosableConnection(value: unknown): value is ClosableConnection {
  return (
    typeof value === "object" &&
    value !== null &&
    "close" in value &&
    typeof value.close === "function"
  );
}

async function waitForSocketClientsToDrain(timeoutMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs;

  while (eventsSocket.clients.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function clearMswSocketClientStore(): void {
  if (typeof window === "undefined") {
    return;
  }

  // Reset MSW's WebSocket client manager in happy-dom/Bun.
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { type: "msw/worker:stop" },
    }),
  );
}

export async function drainSocketClients(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));

  for (const client of eventsSocket.clients) {
    if (isClosableConnection(client)) {
      client.close();
    }
  }

  clearMswSocketClientStore();
  await waitForSocketClientsToDrain();
}

export const eventsSocketHandler = eventsSocket.addEventListener(
  "connection",
  ({ client }) => {
    eventRouter.handleConnection(
      recordingDeliveredEvents(
        delayingAcknowledgements(client as MswSocketClient),
      ),
    );
  },
);
