import type {
  ApiRequestMetricsSnapshot,
  DomainSyncSnapshot,
  PendingWriteQueueItem,
  SyncLaneSnapshot,
} from "@tearleads/client-sdk";
import {
  BLOB_BIND_TRACE_FRAGMENT,
  DOCUMENT_SYNC_TRACE_FRAGMENT,
} from "@tearleads/client-sdk";
import {
  isDiagnosticAction,
  isDiagnosticArea,
} from "../../../host/AppDiagnostics";
import { IDENTITY_TRANSITION_TRACE_FRAGMENT } from "../../../providers/identity/identityTransitionTrace";
import { SEED_RUN_TRACE_FRAGMENT } from "../../../providers/seed/seedRunTrace";
import {
  formatPaneLogLine,
  type PaneLogEntry,
} from "../../../shell/pane/log/PaneLog";
import {
  formatStatusEventCount,
  STATUS_LABELS,
  type SystemStatusSnapshot,
} from "../../../shell/pane/status/useSystemStatusSnapshot";
import type { SecurityIncidentsState } from "../../../stores/security-incidents/securityIncidentsState";
import { BILLING_PURCHASE_TRACE_FRAGMENT } from "../../../utils/billingPurchaseTrace";
import { formatDurationMs } from "../../../utils/formatDurationMs";
import type { EnvironmentRow } from "../environment/useSystemEnvironment";
import { formatApiRequestReport } from "../requests/apiRequestReport";
import { formatSecurityIncidentSection } from "../security/securityIncidentReport";
import {
  formatHeadingText,
  formatMetadataValue,
  formatOpaqueIdentifier,
  formatRecoverySection,
  formatRedactedPresence,
  formatSyncLaneError,
  formatTable,
  isClipboardSafeTransportTrace,
  type SystemMonitorRecoveryReport,
} from "./reportTables";

export type { SystemMonitorRecoveryReport } from "./reportTables";

/**
 * Serializes the System Monitor into a Markdown support report.
 *
 * Markdown because the destination is a support ticket or issue tracker, where
 * it renders as tables and still reads fine as raw text if it does not.
 *
 * Pure, and takes `capturedAt` rather than reading the clock, so the output is
 * fully determined by its inputs and can be asserted verbatim.
 */

export interface SystemMonitorReportFlag {
  readonly label: string;
  readonly value: string;
}

/**
 * The durable write queue as the report sees it.
 *
 * `unavailable` while the local database is still booting and `failed` when
 * the read itself threw, so the report can distinguish "the queue could not be
 * read" (and why not) from "the queue is empty". The items are the SDK's
 * payload-free projection (`PendingWriteQueueItem`). The report omits decrypted
 * display names and redacts every free-text diagnostic — including a failed
 * read's error; serialized Loro updates, storage keys, encryption material,
 * titles, names, errors, and content are never copied into the clipboard
 * report.
 */
export type SystemMonitorWriteQueueReport =
  | { readonly status: "unavailable" }
  | { readonly status: "failed" }
  | {
      readonly status: "available";
      readonly items: ReadonlyArray<PendingWriteQueueItem>;
    };

interface SystemMonitorReportInput {
  readonly apiRequests?: ApiRequestMetricsSnapshot | undefined;
  readonly capturedAt: string;
  readonly environment: ReadonlyArray<EnvironmentRow>;
  /** Developer-mode only; omitted entirely when the tab is not available. */
  readonly featureFlags?: ReadonlyArray<SystemMonitorReportFlag> | undefined;
  readonly logEntries: ReadonlyArray<PaneLogEntry>;
  readonly recovery?: SystemMonitorRecoveryReport | undefined;
  /** The Security tab's incident ledger; `undefined` omits the section. */
  readonly securityIncidents?: SecurityIncidentsState | undefined;
  readonly status: SystemStatusSnapshot;
  /**
   * Identity-wide durable write queue. Omitted entirely (`undefined`) when the
   * caller does not gather it; a present-but-unavailable value renders as such.
   */
  readonly writeQueue?: SystemMonitorWriteQueueReport | undefined;
  /**
   * The active domain scope's sync coordinator snapshot (lanes and failures).
   * `undefined` omits the section; `null` renders it as unavailable.
   */
  readonly syncLanes?: DomainSyncSnapshot | null | undefined;
}

/**
 * Only count/status telemetry with an anchored shape is copied. Arbitrary log
 * messages can contain decrypted names or content, so they fail closed and are
 * omitted. The safe subset is capped so a report stays pasteable.
 */
export const MAX_REPORT_LOG_ENTRIES = 200;

// Composed, not copied: the sync-trace alternatives come from the SDK module
// that emits them, so a new trace shape cannot drift out of the allowlist.
// Every trace line is built from anchored tokens (UUIDs, counts, enums) and
// never carries decrypted content, names, key material, or free-form errors.
//
// Built lazily on first use, NOT at module scope: this module sits in an
// import cycle with the SDK root barrel, and reading the fragment during
// module evaluation crashes app boot (the barrel's namespace is not yet
// initialized). By the time a report is copied, every module is evaluated
// and the live binding is safe to read.
let clipboardSafeLogPattern: RegExp | null = null;

function getClipboardSafeLogPattern(): RegExp {
  clipboardSafeLogPattern ??= new RegExp(
    `(?:^|: )((?:document priming candidates=\\d+ roots=\\d+ primed=\\d+ unroutable=\\d+)|(?:stale root recovery status=(?:already-adopted|ambiguous|context-changed|reassigned|unsupported) candidates=\\d+(?: occurrences=\\d+)?)|(?:remote revalidation scheduled reason=(?:reconnect|startup))|(?:remote revalidation result=(?:applied incomingUpdates=\\d+ attachmentSlots=\\d+|unavailable))|(?:${DOCUMENT_SYNC_TRACE_FRAGMENT})|(?:${BLOB_BIND_TRACE_FRAGMENT})|(?:${IDENTITY_TRANSITION_TRACE_FRAGMENT})|(?:${SEED_RUN_TRACE_FRAGMENT})|(?:${BILLING_PURCHASE_TRACE_FRAGMENT}))$`,
    "u",
  );
  return clipboardSafeLogPattern;
}

function getClipboardSafeLogMessage(message: string): string | null {
  if (message.startsWith("Activity: ")) {
    const [area, action, ...rest] = message
      .slice("Activity: ".length)
      .split(".");
    return isDiagnosticArea(area) &&
      isDiagnosticAction(action) &&
      rest.length === 0
      ? message
      : null;
  }
  if (isClipboardSafeTransportTrace(message)) return message;
  return getClipboardSafeLogPattern().exec(message)?.[1] ?? null;
}

function formatStatusRows(
  status: SystemStatusSnapshot,
): ReadonlyArray<readonly [string, string]> {
  const rows: Array<readonly [string, string]> = [
    [STATUS_LABELS.sqliteWorker, status.sqliteWorker],
    [STATUS_LABELS.id, status.id],
    [STATUS_LABELS.publicKey, status.publicKey],
    [STATUS_LABELS.userId, status.userId],
  ];

  // Mirrors the Status tab, which drops the row entirely when peer user IDs are
  // disabled rather than showing an empty one.
  if (status.peerUserId !== null) {
    rows.push([STATUS_LABELS.peerUserId, status.peerUserId]);
  }

  rows.push(
    [STATUS_LABELS.session, status.session],
    [STATUS_LABELS.network, status.network],
    [STATUS_LABELS.ws, status.ws],
    [STATUS_LABELS.events, formatStatusEventCount(status.events.length)],
  );

  return rows;
}

/**
 * Chooses a code-fence length that the content cannot close early.
 *
 * A log message can be multiline (an error's `String(cause)` may carry a stack
 * trace), so a line of three-or-more backticks inside it would terminate a fixed
 * ```` ``` ```` fence and spill the rest of the log into rendered Markdown. Per
 * CommonMark, a fence of N backticks is closed only by a run of N or more, so a
 * fence one longer than the content's longest backtick run stays intact.
 */
function fenceForContent(content: string): string {
  let longestRun = 0;
  for (const match of content.matchAll(/`+/gu)) {
    longestRun = Math.max(longestRun, match[0].length);
  }
  return "`".repeat(Math.max(3, longestRun + 1));
}

function formatLogSection(
  logEntries: ReadonlyArray<PaneLogEntry>,
): ReadonlyArray<string> {
  const safeEntries = logEntries.flatMap((entry) => {
    const message = getClipboardSafeLogMessage(entry.message);
    return message ? [{ ...entry, message }] : [];
  });
  const omittedCount = logEntries.length - safeEntries.length;
  const omissionNote =
    omittedCount > 0
      ? [
          `_Omitted ${omittedCount} free-form log entr${omittedCount === 1 ? "y" : "ies"} to protect decrypted customer data._`,
          "",
        ]
      : [];
  if (safeEntries.length === 0) {
    return [
      "## Logs",
      "",
      ...omissionNote,
      "_No content-free telemetry entries._",
    ];
  }

  const visible = safeEntries.slice(-MAX_REPORT_LOG_ENTRIES);
  const truncationNote =
    visible.length < safeEntries.length
      ? [
          `_Showing the last ${visible.length} of ${safeEntries.length} content-free telemetry entries._`,
          "",
        ]
      : [];

  const lines = visible.map(formatPaneLogLine);
  const fence = fenceForContent(lines.join("\n"));

  return [
    "## Logs",
    "",
    ...omissionNote,
    ...truncationNote,
    `${fence}text`,
    ...lines,
    fence,
  ];
}

/**
 * Write-queue objects are capped like the log so a busy import (which can queue
 * hundreds of objects) keeps the report pasteable. A truncated section says so.
 */
export const MAX_REPORT_WRITE_QUEUE_ITEMS = 100;

function formatWriteQueueItemHeading(item: PendingWriteQueueItem): string {
  return `${item.objectKind} ${formatOpaqueIdentifier(item.localId)}`;
}

function countWriteQueueOperations(
  items: ReadonlyArray<PendingWriteQueueItem>,
): number {
  return items.reduce(
    (total, item) =>
      total +
      item.operations.reduce(
        (operationTotal, operation) => operationTotal + operation.count,
        0,
      ),
    0,
  );
}

function formatWriteQueueItem(
  item: PendingWriteQueueItem,
): ReadonlyArray<string> {
  const details = formatTable(
    ["Field", "Value"],
    [
      ["Status", item.status],
      ["Category", formatMetadataValue(item.category)],
      ["Primary Refusal", formatMetadataValue(item.primaryRefusalCode)],
      ["Object Kind", item.objectKind],
      ["Namespace", formatRedactedPresence(item.namespace)],
      ["Local ID", formatOpaqueIdentifier(item.localId)],
      ["Remote ID", formatOpaqueIdentifier(item.remoteId)],
      ["Container ID", formatOpaqueIdentifier(item.containerId)],
      ["Organization ID", formatOpaqueIdentifier(item.organizationId)],
      ["Created", formatMetadataValue(item.createdAt)],
      ["Updated", formatMetadataValue(item.updatedAt)],
    ],
  );

  const heading = `### ${formatHeadingText(formatWriteQueueItemHeading(item))}`;

  if (item.operations.length === 0) {
    return [heading, "", details, "", "_No operations._"];
  }

  const operations = formatTable(
    [
      "Operation",
      "Status",
      "Category",
      "Refusal",
      "Count",
      "Bytes",
      "Created",
      "Updated",
      "Last Attempted",
      "Target Container",
      "Last Error",
    ],
    item.operations.map((operation) => [
      operation.kind,
      operation.status,
      formatMetadataValue(operation.category),
      formatMetadataValue(operation.refusalCode),
      String(operation.count),
      operation.kind === "attachment" ? String(operation.byteLength) : "-",
      formatMetadataValue(operation.createdAt),
      formatMetadataValue(operation.updatedAt),
      formatMetadataValue(operation.lastAttemptedAt),
      formatOpaqueIdentifier(operation.targetContainerId),
      formatRedactedPresence(
        operation.lastError ?? operation.lastTryError ?? null,
      ),
    ]),
  );

  return [heading, "", details, "", "**Operations**", "", operations];
}

function formatWriteQueueSection(
  writeQueue: SystemMonitorWriteQueueReport,
): ReadonlyArray<string> {
  const heading = "## Write Queue";
  if (writeQueue.status === "unavailable") {
    return [
      heading,
      "",
      "_The local database is not ready, so the write queue is unavailable._",
    ];
  }
  if (writeQueue.status === "failed") {
    return [heading, "", "_The write queue could not be read._"];
  }

  const { items } = writeQueue;
  if (items.length === 0) {
    return [heading, "", "_No pending writes._"];
  }

  const summary = `_${items.length} queued object(s), ${countWriteQueueOperations(
    items,
  )} pending write operation(s)._`;
  const visible = items.slice(0, MAX_REPORT_WRITE_QUEUE_ITEMS);
  const truncationNote =
    visible.length < items.length
      ? [
          `_Showing the first ${visible.length} of ${items.length} queued objects._`,
          "",
        ]
      : [];

  const itemSections = visible.flatMap((item) => [
    ...formatWriteQueueItem(item),
    "",
  ]);

  return [heading, "", summary, "", ...truncationNote, ...itemSections];
}

function formatSyncLaneProgress(
  progress: SyncLaneSnapshot["progress"],
): string {
  if (!progress) {
    return "-";
  }
  return `${progress.bytesUploaded} / ${progress.bytesTotal} bytes, ${progress.partsCompleted} / ${progress.partsTotal} parts`;
}

function formatSyncLaneRunDurations(
  durations: SyncLaneSnapshot["runDurations"],
): string {
  if (!durations) {
    return "-";
  }
  const average = formatDurationMs(durations.totalMs / durations.count);
  return `last ${formatDurationMs(durations.lastMs)}, average ${average}, max ${formatDurationMs(durations.maxMs)}, total ${formatDurationMs(durations.totalMs)} over ${durations.count} timed run(s)`;
}

function formatSyncLane(lane: SyncLaneSnapshot): ReadonlyArray<string> {
  const details = formatTable(
    ["Field", "Value"],
    [
      ["Phase", lane.phase],
      ["Status", lane.status],
      ["Requested", lane.requested ? "yes" : "no"],
      ["Running", lane.running ? "yes" : "no"],
      ["Last Action", lane.lastAction],
      ["Last Action At", formatMetadataValue(lane.lastActionAt)],
      ["Last Requested", formatMetadataValue(lane.lastRequestedAt)],
      ["Last Started", formatMetadataValue(lane.lastStartedAt)],
      ["Last Completed", formatMetadataValue(lane.lastCompletedAt)],
      ["Last Failed", formatMetadataValue(lane.lastFailedAt)],
      ["Last Error", formatSyncLaneError(lane.lastError)],
      ["Error Count", String(lane.errorCount)],
      ["Request Count", String(lane.requestCount)],
      ["Run Count", String(lane.runCount)],
      ["Run Durations", formatSyncLaneRunDurations(lane.runDurations)],
      ["Registration Index", String(lane.registrationIndex)],
      ["Progress", formatSyncLaneProgress(lane.progress)],
      ["Blob Storage Key", formatRedactedPresence(lane.blobStorageKey)],
    ],
  );

  return [`### ${lane.phase} lane ${lane.registrationIndex}`, "", details];
}

function formatSyncLanesSection(
  snapshot: DomainSyncSnapshot | null,
): ReadonlyArray<string> {
  const heading = "## Sync Lanes";
  if (!snapshot) {
    return [
      heading,
      "",
      "_The local database is not ready, so sync lanes are unavailable._",
    ];
  }

  const coordinator = formatTable(
    ["Field", "Value"],
    [
      ["Pending Work", snapshot.hasPendingWork ? "yes" : "no"],
      ["Pump Active", snapshot.pumpActive ? "yes" : "no"],
      ["Snapshot Updated", formatMetadataValue(snapshot.updatedAt)],
    ],
  );

  if (snapshot.lanes.length === 0) {
    return [heading, "", coordinator, "", "_No active sync lanes._"];
  }

  const laneSections = snapshot.lanes.flatMap((lane) => [
    ...formatSyncLane(lane),
    "",
  ]);

  return [heading, "", coordinator, "", ...laneSections];
}

export function formatSystemMonitorReport(
  input: SystemMonitorReportInput,
): string {
  const sections: string[] = [
    "# System Monitor Report",
    "",
    `_Captured ${input.capturedAt}_`,
    "",
    "## Environment",
    "",
    formatTable(
      ["Field", "Value"],
      input.environment.map((row) => [row.label, row.value] as const),
    ),
    "",
    "## Status",
    "",
    formatTable(["Field", "Value"], formatStatusRows(input.status)),
    "",
  ];

  if (input.featureFlags && input.featureFlags.length > 0) {
    sections.push(
      "## Feature Flags",
      "",
      formatTable(
        ["Flag", "State"],
        input.featureFlags.map((flag) => [flag.label, flag.value] as const),
      ),
      "",
    );
  }

  if (input.writeQueue !== undefined) {
    sections.push(...formatWriteQueueSection(input.writeQueue), "");
  }

  if (input.recovery !== undefined) {
    sections.push(...formatRecoverySection(input.recovery), "");
  }

  if (input.securityIncidents !== undefined) {
    sections.push(
      ...formatSecurityIncidentSection(input.securityIncidents),
      "",
    );
  }

  if (input.apiRequests !== undefined) {
    sections.push(...formatApiRequestReport(input.apiRequests), "");
  }

  if (input.syncLanes !== undefined) {
    sections.push(...formatSyncLanesSection(input.syncLanes), "");
  }

  sections.push(...formatLogSection(input.logEntries), "");

  return sections.join("\n");
}
