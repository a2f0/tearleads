import type { Device } from "@tearleads/bob-and-alice/harness/device";
import { until } from "@tearleads/bob-and-alice/harness/until";

export interface WsFrame {
  readonly type?: unknown;
  readonly declarationId?: unknown;
  readonly containerIds?: unknown;
  readonly containerId?: unknown;
  readonly documentId?: unknown;
}

function parseWsFrame(raw: unknown): WsFrame | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(raw));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  return {
    type: Reflect.get(parsed, "type"),
    declarationId: Reflect.get(parsed, "declarationId"),
    containerIds: Reflect.get(parsed, "containerIds"),
    containerId: Reflect.get(parsed, "containerId"),
    documentId: Reflect.get(parsed, "documentId"),
  };
}

export interface ConnectedRealtimeSocket {
  readonly frames: WsFrame[];
  readonly closedEvent: () => {
    readonly code: number;
    readonly reason: string;
  } | null;
  readonly isClosed: () => boolean;
  readonly declare: (containerIds: readonly string[]) => Promise<string[]>;
  readonly waitForClose: (timeoutMs?: number) => Promise<{
    readonly code: number;
    readonly reason: string;
  }>;
  readonly waitForFrame: (
    from: number,
    predicate: (frame: WsFrame) => boolean,
    label: string,
  ) => Promise<WsFrame>;
  readonly close: () => void;
}

interface SocketCloseInfo {
  readonly code: number;
  readonly reason: string;
}

function waitForSocketOpen(
  ws: WebSocket,
  label: string,
  onClose: (event: SocketCloseInfo) => void,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let opened = false;
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
    };
    const onOpen = () => {
      opened = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`${label} WebSocket failed to open`));
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", (event: CloseEvent) => {
      onClose({ code: event.code, reason: event.reason });
      if (!opened) {
        cleanup();
        reject(
          new Error(
            `${label} WebSocket closed before open (${event.code}: ${event.reason})`,
          ),
        );
      }
    });
  });
}

/**
 * Opens an authenticated server-events WebSocket for `device` via the SDK's
 * public `requestWebSocketTicket` and `openServerEventsSocket` APIs.
 */
export async function connectRealtimeSocket(
  device: Device,
  onFrame?: (frame: WsFrame) => void,
): Promise<ConnectedRealtimeSocket> {
  const ticket = await device.sdk.requestWebSocketTicket();
  if (!ticket) throw device.failure("could not mint a WebSocket ticket");
  const wsOrigin = `${device.apiOrigin.replace(/^http/u, "ws")}/events`;
  const ws = device.sdk.openServerEventsSocket(wsOrigin, ticket);
  const frames: WsFrame[] = [];
  let closed: SocketCloseInfo | null = null;
  ws.addEventListener("message", (event) => {
    const parsed = parseWsFrame(event.data);
    if (!parsed) return;
    frames.push(parsed);
    onFrame?.(parsed);
  });
  await waitForSocketOpen(ws, device.label, (info) => {
    closed = info;
  });

  return {
    frames,
    closedEvent: () => closed,
    isClosed: () => closed !== null,
    async declare(containerIds: readonly string[]): Promise<string[]> {
      const declarationId = crypto.randomUUID();
      const from = frames.length;
      ws.send(
        JSON.stringify({
          type: "known_containers",
          declarationId,
          containerIds,
        }),
      );
      let ack: WsFrame | undefined;
      await until(() => {
        ack = frames
          .slice(from)
          .find(
            (frame) =>
              frame.type === "known_containers_ack" &&
              frame.declarationId === declarationId,
          );
        return ack !== undefined;
      }, `${device.label} known_containers_ack`);
      return Array.isArray(ack?.containerIds)
        ? ack.containerIds.filter((id): id is string => typeof id === "string")
        : [];
    },
    async waitForClose(timeoutMs?: number) {
      await until(
        () => closed !== null,
        `${device.label} WebSocket to close`,
        timeoutMs,
      );
      if (!closed) throw new Error(`${device.label} WebSocket did not close`);
      return closed;
    },
    async waitForFrame(
      from: number,
      predicate: (frame: WsFrame) => boolean,
      label: string,
    ): Promise<WsFrame> {
      let matched: WsFrame | undefined;
      await until(() => {
        matched = frames.slice(from).find(predicate);
        return matched !== undefined;
      }, label);
      if (!matched) throw new Error(`Expected ${label}`);
      return matched;
    },
    close(): void {
      if (closed === null) ws.close();
    },
  };
}

/** Observed `POST /auth/ws-ticket` exchanges for `device`. */
export function ticketRequests(device: Device) {
  return device.transport.history.filter(
    ({ method, path }) => method === "POST" && path === "/auth/ws-ticket",
  );
}

/** Observed `POST /auth/verify` session login exchanges for `device`. */
export function authVerifyRequests(device: Device) {
  return device.transport.history.filter(
    ({ method, path }) => method === "POST" && path === "/auth/verify",
  );
}

/** Current realtime state reported by `device`'s live sync engine. */
export async function currentRealtimeState(
  device: Device,
): Promise<string | null> {
  const status = await device.engine.dispatch({ method: "syncStatus" });
  return status.kind === "syncStatus" ? status.status.realtimeState : null;
}

/**
 * Waits for `device`'s automatic sync WebSocket to reach `acknowledged` and
 * lets any initial/reconnect catch-up crawl settle.
 */
export async function waitForRealtimeAcknowledged(
  device: Device,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  await until(
    async () => (await currentRealtimeState(device)) === "acknowledged",
    label,
    timeoutMs,
  );
  await device.idle();
}

/** Runs `run` while collecting `onSyncTrace` messages from `device`'s engine. */
export async function withObservedSyncTraces(
  device: Device,
  run: (traces: readonly string[]) => Promise<void>,
): Promise<void> {
  if (!device.engine.onSyncTrace) {
    throw device.failure("engine does not expose onSyncTrace");
  }
  const traces: string[] = [];
  const unsubscribe = device.engine.onSyncTrace((message) => {
    traces.push(message);
  });
  try {
    await run(traces);
  } finally {
    unsubscribe();
  }
}

/** Observed singular or batched pull requests referencing `documentId`. */
export function documentSyncRequests(device: Device, documentId: string) {
  const singularPath = `/documents/${documentId}/sync`;
  return device.transport.history.filter((entry) => {
    if (entry.path === singularPath) return true;
    if (entry.path !== "/documents/pulls/query") return false;
    const items =
      typeof entry.body === "object" && entry.body !== null
        ? Reflect.get(entry.body, "items")
        : undefined;
    return (
      Array.isArray(items) &&
      items.some(
        (item) =>
          typeof item === "object" &&
          item !== null &&
          Reflect.get(item, "documentId") === documentId,
      )
    );
  });
}
