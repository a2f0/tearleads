import type { WsServerMessage } from "@tearleads/validators/realtime";

export type WsConnectFailureReason =
  | "open-failed"
  | "ticket-failed"
  | "ticket-timeout"
  | "ticket-unavailable";

export type WsDisconnectReason =
  | "closed"
  | "error"
  | "handshake-timeout"
  | "stopped";

export interface WsDisconnectDetails {
  readonly clean?: boolean | undefined;
  readonly code?: number | undefined;
  readonly reason: WsDisconnectReason;
}

const WS_LOG_PREFIX = "WebSocket: ";
const WS_HINT_BATCH_WINDOW_MS = 1_000;
export const WS_INTEREST_TIMEOUT_LOG = `${WS_LOG_PREFIX}interest acknowledgement timed out`;
export const WS_MEMBERSHIPS_UNAVAILABLE_LOG = `${WS_LOG_PREFIX}organization memberships unavailable`;
export const WS_UNRECOGNIZED_FRAME_LOG = `${WS_LOG_PREFIX}ignored unrecognized frame`;

type WsHintMessage = Extract<
  WsServerMessage,
  {
    readonly type: `${"document" | "container"}_${string}` | "user_registered";
  }
>;
type WsHintType = WsHintMessage["type"];

const UUID_FRAGMENT =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CONTAINER_TARGET_FRAGMENT = `(?:containers=0|container=${UUID_FRAGMENT}|containers=\\d+ first=${UUID_FRAGMENT})`;
const HINT_TYPE_FRAGMENT =
  "document_update_created|document_mutation_created|container_mutation_created|container_children_changed|container_path_changed|user_registered";

/**
 * Closed-vocabulary alternatives (without the `WebSocket: ` prefix) for
 * clipboard-safe System Monitor support reports. Covers connection lifecycle,
 * interest updates, coalesced hint-burst counts, and low-volume control/resync
 * signals. Individual per-document/container hint lines stay out of the report
 * (and bursts are coalesced before reaching `LogProvider`'s ring buffer) so
 * sync bursts cannot crowd out seed, sync, or blob-bind traces. Only opaque
 * UUIDs, integer counts/codes, and enumerated protocol tags pass; everything
 * else fails closed.
 */
const CONNECTION_TRACE_FRAGMENT =
  "(?:connected|reconnected) containers=\\d+ generation=\\d+(?: refused=\\d+)?|" +
  "interest updated accepted=\\d+ total=\\d+(?: refused=\\d+)?|" +
  "disconnected reason=(?:error|handshake-timeout|stopped)|" +
  "disconnected reason=closed(?: code=\\d+(?: clean=(?:true|false))?)?|" +
  "connect failed reason=(?:open-failed|ticket-failed|ticket-timeout|ticket-unavailable)|" +
  "reconnect scheduled attempt=\\d+ delayMs=\\d+|" +
  "interest acknowledgement timed out|" +
  "organization memberships unavailable|" +
  "ignored unrecognized frame|" +
  "ignored unrecognized frames count=\\d+|" +
  `hints received=\\d+(?: (?:${HINT_TYPE_FRAGMENT})=\\d+)+(?: documents=\\d+)?(?: containers=\\d+)?`;
const CONTROL_FRAME_TRACE_FRAGMENT =
  `known_organizations_ack organization=(?:${UUID_FRAGMENT}|none) authorized=(?:true|false)|` +
  `resync_required ${CONTAINER_TARGET_FRAGMENT}|` +
  `organization_read_model_(?:changed|access_revoked) organization=${UUID_FRAGMENT}|` +
  `(?:shared_with_you|organization_memberships_changed) user=${UUID_FRAGMENT}`;

/** Anchored validator for clipboard-safe WebSocket log entries. */
export const WEBSOCKET_TRACE_PATTERN = new RegExp(
  `^WebSocket: (?:${CONNECTION_TRACE_FRAGMENT}|${CONTROL_FRAME_TRACE_FRAGMENT})$`,
  "u",
);

function formatContainerTarget(containerIds: readonly string[]): string {
  const first = containerIds[0];
  if (first === undefined) return "containers=0";
  if (containerIds.length === 1) return `container=${first}`;
  return `containers=${containerIds.length} first=${first}`;
}

export function formatWsConnectedLog(input: {
  readonly acceptedCount: number;
  readonly generation: number;
  readonly reconnecting: boolean;
  readonly refusedCount: number;
}): string {
  const verb = input.reconnecting ? "reconnected" : "connected";
  const refused =
    input.refusedCount > 0 ? ` refused=${input.refusedCount}` : "";
  return `${WS_LOG_PREFIX}${verb} containers=${input.acceptedCount} generation=${input.generation}${refused}`;
}

export function formatWsInterestUpdatedLog(input: {
  readonly acceptedCount: number;
  readonly refusedCount: number;
  readonly totalCount: number;
}): string {
  const refused =
    input.refusedCount > 0 ? ` refused=${input.refusedCount}` : "";
  return `${WS_LOG_PREFIX}interest updated accepted=${input.acceptedCount} total=${input.totalCount}${refused}`;
}

export function formatWsDisconnectedLog(details: WsDisconnectDetails): string {
  if (details.reason === "closed" && details.code !== undefined) {
    const clean =
      details.clean === undefined ? "" : ` clean=${String(details.clean)}`;
    return `${WS_LOG_PREFIX}disconnected reason=closed code=${details.code}${clean}`;
  }
  return `${WS_LOG_PREFIX}disconnected reason=${details.reason}`;
}

export function formatWsConnectFailedLog(
  reason: WsConnectFailureReason,
): string {
  return `${WS_LOG_PREFIX}connect failed reason=${reason}`;
}

export function formatWsReconnectScheduledLog(input: {
  readonly attempt: number;
  readonly delayMs: number;
}): string {
  return `${WS_LOG_PREFIX}reconnect scheduled attempt=${input.attempt} delayMs=${input.delayMs}`;
}

/**
 * Formats an incoming server WebSocket frame for System Monitor's Logs pane.
 * Returns `null` for `known_containers_ack`, which is logged with accepted /
 * refused counts once the interest tracker reconciles the declaration.
 */
export function formatWsServerMessageLog(
  message: WsServerMessage,
): string | null {
  switch (message.type) {
    case "known_containers_ack":
      return null;
    case "known_organizations_ack":
      return `${WS_LOG_PREFIX}known_organizations_ack organization=${message.organizationId ?? "none"} authorized=${String(message.authorized)}`;
    case "resync_required":
    case "container_children_changed":
    case "container_path_changed":
      return `${WS_LOG_PREFIX}${message.type} ${formatContainerTarget(message.containerIds)}`;
    case "organization_read_model_changed":
    case "organization_read_model_access_revoked":
      return `${WS_LOG_PREFIX}${message.type} organization=${message.organizationId}`;
    case "shared_with_you":
    case "organization_memberships_changed":
    case "user_registered":
      return `${WS_LOG_PREFIX}${message.type} user=${message.userId}`;
    case "document_update_created": {
      const updates =
        message.updateIds === undefined
          ? ""
          : ` updates=${message.updateIds.length}`;
      return `${WS_LOG_PREFIX}document_update_created document=${message.documentId} ${formatContainerTarget(message.containerIds)}${updates}`;
    }
    case "document_mutation_created":
      return `${WS_LOG_PREFIX}document_mutation_created event=${message.eventType} document=${message.documentId} ${formatContainerTarget(message.containerIds)}`;
    case "container_mutation_created": {
      const parent =
        message.parentId === undefined
          ? ""
          : ` parent=${message.parentId ?? "root"}`;
      const previousParent =
        message.previousParentId === undefined
          ? ""
          : ` previousParent=${message.previousParentId ?? "root"}`;
      return `${WS_LOG_PREFIX}container_mutation_created event=${message.eventType} container=${message.containerId}${parent}${previousParent}`;
    }
  }
}

type BatchTimerHandle = ReturnType<typeof setTimeout>;

export interface WsEventLogBatcherOptions {
  readonly clearTimer?: ((timer: BatchTimerHandle) => void) | undefined;
  readonly scheduleTimer?:
    | ((callback: () => void, delayMs: number) => BatchTimerHandle)
    | undefined;
  readonly windowMs?: number | undefined;
}

export interface WsEventLogBatcher {
  /** Cancels any pending window timer and drops buffered counts (unmount). */
  dispose(): void;
  /** Emits any buffered burst summary immediately and closes the window. */
  flush(): void;
  recordMessage(message: WsServerMessage): void;
  recordUnrecognized(): void;
}

interface HintBatchBuffer {
  readonly containerIds: Set<string>;
  count: number;
  readonly countsByType: Map<WsHintType, number>;
  readonly documentIds: Set<string>;
  lastHint: WsHintMessage | null;
  unrecognizedCount: number;
}

function isWsHintMessage(message: WsServerMessage): message is WsHintMessage {
  return (
    message.type === "document_update_created" ||
    message.type === "document_mutation_created" ||
    message.type === "container_mutation_created" ||
    message.type === "container_children_changed" ||
    message.type === "container_path_changed" ||
    message.type === "user_registered"
  );
}

function recordHintIntoBuffer(
  buffer: HintBatchBuffer,
  message: WsHintMessage,
): void {
  buffer.count += 1;
  buffer.lastHint = message;
  buffer.countsByType.set(
    message.type,
    (buffer.countsByType.get(message.type) ?? 0) + 1,
  );
  if ("documentId" in message) buffer.documentIds.add(message.documentId);
  if ("containerId" in message) buffer.containerIds.add(message.containerId);
  if ("containerIds" in message) {
    for (const id of message.containerIds) buffer.containerIds.add(id);
  }
}

function formatHintBatchSummary(buffer: HintBatchBuffer): string {
  const parts = [`${WS_LOG_PREFIX}hints received=${buffer.count}`];
  const order: ReadonlyArray<WsHintType> = [
    "document_update_created",
    "document_mutation_created",
    "container_mutation_created",
    "container_children_changed",
    "container_path_changed",
    "user_registered",
  ];
  for (const type of order) {
    const count = buffer.countsByType.get(type);
    if (count !== undefined && count > 0) parts.push(`${type}=${count}`);
  }
  if (buffer.documentIds.size > 0) {
    parts.push(`documents=${buffer.documentIds.size}`);
  }
  if (buffer.containerIds.size > 0) {
    parts.push(`containers=${buffer.containerIds.size}`);
  }
  return parts.join(" ");
}

function resetHintBuffer(buffer: HintBatchBuffer): void {
  buffer.count = 0;
  buffer.lastHint = null;
  buffer.countsByType.clear();
  buffer.documentIds.clear();
  buffer.containerIds.clear();
  buffer.unrecognizedCount = 0;
}

function emitBufferedHints(
  buffer: HintBatchBuffer,
  log: (message: string) => void,
): void {
  if (buffer.count === 1 && buffer.lastHint !== null) {
    const line = formatWsServerMessageLog(buffer.lastHint);
    if (line !== null) log(line);
  } else if (buffer.count > 1) {
    log(formatHintBatchSummary(buffer));
  }
  if (buffer.unrecognizedCount === 1) {
    log(WS_UNRECOGNIZED_FRAME_LOG);
  } else if (buffer.unrecognizedCount > 1) {
    log(
      `${WS_LOG_PREFIX}ignored unrecognized frames count=${buffer.unrecognizedCount}`,
    );
  }
  resetHintBuffer(buffer);
}

/**
 * Logs low-volume WebSocket control frames immediately and coalesces bursts of
 * per-document/container invalidation hints and unrecognized frames to at most
 * one summary line per window. A lone hint logs immediately with its full IDs,
 * while sustained sync/seed bursts cannot evict older traces from `LogProvider`
 * or trigger per-frame re-renders.
 */
export function createWsEventLogBatcher(
  log: (message: string) => void,
  options?: WsEventLogBatcherOptions,
): WsEventLogBatcher {
  const windowMs = options?.windowMs ?? WS_HINT_BATCH_WINDOW_MS;
  const clearTimer = options?.clearTimer ?? ((timer) => clearTimeout(timer));
  const scheduleTimer =
    options?.scheduleTimer ?? ((cb, delay) => setTimeout(cb, delay));
  const buffer: HintBatchBuffer = {
    containerIds: new Set(),
    count: 0,
    countsByType: new Map(),
    documentIds: new Set(),
    lastHint: null,
    unrecognizedCount: 0,
  };
  let activeTimer: BatchTimerHandle | null = null;

  const cancelTimer = (): void => {
    if (activeTimer === null) return;
    clearTimer(activeTimer);
    activeTimer = null;
  };
  const onWindowElapsed = (): void => {
    activeTimer = null;
    if (buffer.count === 0 && buffer.unrecognizedCount === 0) return;
    emitBufferedHints(buffer, log);
    activeTimer = scheduleTimer(onWindowElapsed, windowMs);
  };
  const openWindow = (): void => {
    activeTimer = scheduleTimer(onWindowElapsed, windowMs);
  };

  return {
    dispose() {
      cancelTimer();
      resetHintBuffer(buffer);
    },
    flush() {
      cancelTimer();
      emitBufferedHints(buffer, log);
    },
    recordMessage(message) {
      if (message.type === "known_containers_ack") return;
      if (!isWsHintMessage(message)) {
        const line = formatWsServerMessageLog(message);
        if (line !== null) log(line);
        return;
      }
      if (activeTimer === null) {
        const line = formatWsServerMessageLog(message);
        if (line !== null) log(line);
        openWindow();
      } else {
        recordHintIntoBuffer(buffer, message);
      }
    },
    recordUnrecognized() {
      if (activeTimer === null) {
        log(WS_UNRECOGNIZED_FRAME_LOG);
        openWindow();
      } else {
        buffer.unrecognizedCount += 1;
      }
    },
  };
}
