import { expect } from "bun:test";
import type { Device } from "../harness/device";
import { until } from "../harness/until";

/**
 * Verifies that the HTTP requests recorded on `writer` since `fromIndex`
 * fetched `subjectUserId`'s device chain once, rekeyed `folderId` after that
 * read, and created the document after the rekey.
 */
export function expectDeviceReadThenRekeyBeforeWrite(
  writer: Device,
  fromIndex: number,
  subjectUserId: string,
  folderId: string,
): void {
  const paths = writer.transport.history
    .slice(fromIndex)
    .map(({ path }) => path);
  const devicesPath = `/auth/device-states/${subjectUserId}`;
  const [read, ...more] = paths.filter((path) => path.includes(devicesPath));
  if (!read) throw writer.failure(`did not read ${subjectUserId}'s devices`);
  expect(more).toEqual([]);
  const rekeyed = paths.indexOf(`/containers/${folderId}/rekey`);
  expect(rekeyed).toBeGreaterThan(paths.indexOf(read));
  expect(paths.indexOf("/documents")).toBeGreaterThan(rekeyed);
}

export interface WsFrame {
  readonly type?: unknown;
  readonly declarationId?: unknown;
  readonly containerIds?: unknown;
  readonly containerId?: unknown;
  readonly documentId?: unknown;
  readonly userId?: unknown;
  readonly keyEpoch?: unknown;
}

function parseWsFrame(raw: unknown): WsFrame | null {
  const parsed: unknown = JSON.parse(String(raw));
  if (typeof parsed !== "object" || parsed === null) return null;
  const frame: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    frame[key] = value;
  }
  return frame;
}

/**
 * Opens a real authenticated server-events WebSocket for `device` through the
 * SDK's public `requestWebSocketTicket` + `openServerEventsSocket` surface.
 */
export async function connectRealtime(
  device: Device,
  onFrame?: (frame: WsFrame) => void,
) {
  const ticket = await device.sdk.requestWebSocketTicket();
  if (!ticket) throw device.failure("could not mint a WebSocket ticket");
  const wsOrigin = `${device.apiOrigin.replace(/^http/u, "ws")}/events`;
  const ws = device.sdk.openServerEventsSocket(wsOrigin, ticket);
  const frames: WsFrame[] = [];
  let closed: { readonly code: number; readonly reason: string } | null = null;
  ws.addEventListener("message", (event) => {
    const parsed = parseWsFrame(event.data);
    if (!parsed) return;
    frames.push(parsed);
    onFrame?.(parsed);
  });
  await new Promise<void>((resolve, reject) => {
    let opened = false;
    const onOpen = () => {
      opened = true;
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error(`${device.label} WebSocket failed to open`));
    };
    const onEarlyClose = (event: CloseEvent) => {
      closed = { code: event.code, reason: event.reason };
      if (!opened) {
        cleanup();
        reject(
          new Error(
            `${device.label} WebSocket closed before open (${event.code}: ${event.reason})`,
          ),
        );
      }
    };
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
    };
    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    ws.addEventListener("close", onEarlyClose);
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
