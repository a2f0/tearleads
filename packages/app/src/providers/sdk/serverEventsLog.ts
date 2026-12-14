import type { WsServerMessage } from "@tearleads/validators/realtime";

export type WsConnectFailureReason =
  | "open-failed"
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
export const WS_INTEREST_TIMEOUT_LOG = `${WS_LOG_PREFIX}interest acknowledgement timed out`;
export const WS_MEMBERSHIPS_UNAVAILABLE_LOG = `${WS_LOG_PREFIX}organization memberships unavailable`;
export const WS_UNRECOGNIZED_FRAME_LOG = `${WS_LOG_PREFIX}ignored unrecognized frame`;

const UUID_FRAGMENT =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CONTAINER_TARGET_FRAGMENT = `(?:containers=0|container=${UUID_FRAGMENT}|containers=\\d+ first=${UUID_FRAGMENT})`;
const CONTAINER_EVENT_TYPE_FRAGMENT = [
  "container\\.create",
  "container\\.grant",
  "container\\.move",
  "container\\.recite",
  "container\\.rekey",
  "container\\.revoke",
].join("|");
const DOCUMENT_EVENT_TYPE_FRAGMENT = [
  "document\\.link",
  "document\\.purge",
  "document\\.unlink",
].join("|");

/**
 * Closed-vocabulary alternatives (without the `WebSocket: ` prefix) for
 * clipboard-safe System Monitor support reports. Only opaque UUIDs, integer
 * counts/codes, and enumerated protocol tags pass; decrypted customer data,
 * bearer tokens, tickets, cursors, and unknown server strings fail closed.
 */
const WEBSOCKET_TRACE_BODY_FRAGMENT = [
  "(?:connected|reconnected) containers=\\d+ generation=\\d+(?: refused=\\d+)?",
  "interest updated accepted=\\d+ total=\\d+(?: refused=\\d+)?",
  "disconnected reason=(?:error|handshake-timeout|stopped)",
  "disconnected reason=closed(?: code=\\d+(?: clean=(?:true|false))?)?",
  "connect failed reason=(?:open-failed|ticket-timeout|ticket-unavailable)",
  "reconnect scheduled attempt=\\d+ delayMs=\\d+",
  "interest acknowledgement timed out",
  "organization memberships unavailable",
  "ignored unrecognized frame",
  `known_organizations_ack organization=(?:${UUID_FRAGMENT}|none) authorized=(?:true|false)`,
  `resync_required ${CONTAINER_TARGET_FRAGMENT}`,
  `organization_read_model_changed organization=${UUID_FRAGMENT}`,
  `organization_read_model_access_revoked organization=${UUID_FRAGMENT}`,
  `shared_with_you user=${UUID_FRAGMENT}`,
  `organization_memberships_changed user=${UUID_FRAGMENT}`,
  `document_update_created document=${UUID_FRAGMENT} ${CONTAINER_TARGET_FRAGMENT}(?: updates=\\d+)?`,
  `document_mutation_created event=(?:${DOCUMENT_EVENT_TYPE_FRAGMENT}) document=${UUID_FRAGMENT} ${CONTAINER_TARGET_FRAGMENT}`,
  `container_mutation_created event=(?:${CONTAINER_EVENT_TYPE_FRAGMENT}) container=${UUID_FRAGMENT}(?: parent=(?:${UUID_FRAGMENT}|root))?(?: previousParent=(?:${UUID_FRAGMENT}|root))?`,
  `container_children_changed ${CONTAINER_TARGET_FRAGMENT}`,
  `container_path_changed ${CONTAINER_TARGET_FRAGMENT}`,
  `user_registered user=${UUID_FRAGMENT}`,
]
  .map((alternative) => `(?:${alternative})`)
  .join("|");

/** Anchored validator for clipboard-safe WebSocket log entries. */
export const WEBSOCKET_TRACE_PATTERN = new RegExp(
  `^WebSocket: (?:${WEBSOCKET_TRACE_BODY_FRAGMENT})$`,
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
      return `${WS_LOG_PREFIX}resync_required ${formatContainerTarget(message.containerIds)}`;
    case "organization_read_model_changed":
      return `${WS_LOG_PREFIX}organization_read_model_changed organization=${message.organizationId}`;
    case "organization_read_model_access_revoked":
      return `${WS_LOG_PREFIX}organization_read_model_access_revoked organization=${message.organizationId}`;
    case "shared_with_you":
      return `${WS_LOG_PREFIX}shared_with_you user=${message.userId}`;
    case "organization_memberships_changed":
      return `${WS_LOG_PREFIX}organization_memberships_changed user=${message.userId}`;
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
    case "container_children_changed":
      return `${WS_LOG_PREFIX}container_children_changed ${formatContainerTarget(message.containerIds)}`;
    case "container_path_changed":
      return `${WS_LOG_PREFIX}container_path_changed ${formatContainerTarget(message.containerIds)}`;
    case "user_registered":
      return `${WS_LOG_PREFIX}user_registered user=${message.userId}`;
  }
}
