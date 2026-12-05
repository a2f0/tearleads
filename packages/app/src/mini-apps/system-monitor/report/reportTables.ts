import type { RecoverySummary } from "@tearleads/client-sdk";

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
