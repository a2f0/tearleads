import type { RecoverySummary } from "@tearleads/client-sdk";
import { parseSyncRefusalCode } from "@tearleads/client-sdk/engine-workflows";

export type SystemMonitorRecoveryReport =
  | { readonly status: "unavailable" }
  | { readonly status: "available"; readonly summary: RecoverySummary };

/**
 * Escapes a value for a Markdown table cell. A stray `|` would otherwise split
 * a cell into two and silently corrupt the row.
 */
function escapeTableCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/[\r\n]+/gu, " ");
}

function formatTableRow(cells: ReadonlyArray<string>): string {
  return `| ${cells.map(escapeTableCell).join(" | ")} |`;
}

export function formatTable(
  headers: ReadonlyArray<string>,
  rows: ReadonlyArray<ReadonlyArray<string>>,
): string {
  const lines = [
    formatTableRow(headers),
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map(formatTableRow),
  ];
  return lines.join("\n");
}

function hasText(value: string | null): value is string {
  return value !== null && value.trim().length > 0;
}

/** A missing timestamp or free-text value renders as a dash, never a blank cell. */
export function formatMetadataValue(value: string | null): string {
  return hasText(value) ? value : "-";
}

export function formatRedactedPresence(value: string | null): string {
  return hasText(value) ? "[redacted]" : "-";
}

/**
 * A lane's error, readable when it is one of the engine's fixed refusal codes.
 * Any other text may quote a document, so it stays redacted.
 */
export function formatSyncLaneError(value: string | null): string {
  return parseSyncRefusalCode(value) ?? formatRedactedPresence(value);
}

const OPAQUE_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function formatOpaqueIdentifier(value: string | null): string {
  if (!hasText(value)) {
    return "-";
  }
  return OPAQUE_UUID_PATTERN.test(value.trim()) ? value.trim() : "[redacted]";
}

/** Collapses newlines so a multiline value cannot break a Markdown heading. */
export function formatHeadingText(value: string): string {
  return value.replace(/[\r\n]+/gu, " ").trim();
}

export function formatRecoverySection(
  recovery: SystemMonitorRecoveryReport,
): ReadonlyArray<string> {
  const heading = "## Recovery";
  if (recovery.status === "unavailable") {
    return [
      heading,
      "",
      "_The local database is not ready, so recovery counts are unavailable._",
    ];
  }
  const { summary } = recovery;
  return [
    heading,
    "",
    formatTable(
      ["Field", "Value"],
      [
        ["Total Items", String(summary.totalCount)],
        ["Active Organization Items", String(summary.activeOrgItemCount)],
        ["Detached Organization Items", String(summary.detachedOrgItemCount)],
        ["Orphaned Documents", String(summary.orphanedDocumentCount)],
        ["Retained Folders", String(summary.retainedFolderCount)],
        ["Pending Folder Moves", String(summary.pendingFolderMoveCount)],
        ["Local Notices", String(summary.noticeCount)],
      ],
    ),
  ];
}

const UUID_FRAGMENT =
  "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const CONTAINER_TARGET_FRAGMENT = `(?:containers=0|container=${UUID_FRAGMENT}|containers=\\d+ first=${UUID_FRAGMENT})`;
const HINT_TYPE_FRAGMENT =
  "document_update_created|document_mutation_created|container_mutation_created|container_children_changed|container_path_changed|user_registered|user_key_epoch_changed";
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
const WEBSOCKET_TRACE_PATTERN = new RegExp(
  `^WebSocket: (?:${CONNECTION_TRACE_FRAGMENT}|${CONTROL_FRAME_TRACE_FRAGMENT})$`,
  "u",
);

/** Anchored validator for clipboard-safe host connection boundary events. */
const HOST_CONNECTION_TRACE_PATTERN =
  /^HostConnection: event=(?:path-changed|resumed|suspended)$/u;

/** Whether `message` is an allowlisted content-free transport trace line. */
export function isClipboardSafeTransportTrace(message: string): boolean {
  return (
    WEBSOCKET_TRACE_PATTERN.test(message) ||
    HOST_CONNECTION_TRACE_PATTERN.test(message)
  );
}
