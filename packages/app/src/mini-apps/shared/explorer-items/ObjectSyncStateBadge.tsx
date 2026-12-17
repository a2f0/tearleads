import type {
  ContainerDocumentObjectSyncState,
  ContainerDocumentObjectSyncStatus,
} from "@tearleads/client-sdk";
import { classNames } from "../../../components/shared/classNames";
import {
  SyncGlyph,
  type SyncGlyphTone,
} from "../../../components/shared/SyncGlyph";
import { formatSyncRefusalCode } from "../../../components/shared/syncRefusalLabels";
import { formatByteLength } from "../../../utils/formatByteLength";
import "../../../components/mini-app/item-view/MiniAppItemView.css";

const COUNT_FORMATTER = new Intl.NumberFormat();
const PLURAL_RULES = new Intl.PluralRules();

function formatCount(
  value: number,
  labels: { one: string; other: string },
): string {
  const noun = PLURAL_RULES.select(value) === "one" ? labels.one : labels.other;
  return `${COUNT_FORMATTER.format(value)} ${noun}`;
}

function getObjectSyncStateLabel(
  syncState: ContainerDocumentObjectSyncState,
): string {
  if (syncState.status === "synced") {
    return "Synced";
  }

  if (syncState.status === "error") {
    return "Error";
  }

  if (syncState.status === "blocked") {
    return "Blocked";
  }

  if (syncState.pendingAttachmentCount > 0) {
    return formatCount(syncState.pendingAttachmentCount, {
      one: "blob",
      other: "blobs",
    });
  }

  if (syncState.status === "local-only") {
    return "Local";
  }

  return "Pending";
}

function getObjectSyncStateTitle(
  syncState: ContainerDocumentObjectSyncState,
  online: boolean,
): string {
  const details: string[] = [];

  if (!online && syncState.status !== "synced") {
    details.push("Offline");
  }
  if (syncState.pendingUpdateCount > 0) {
    details.push(
      formatCount(syncState.pendingUpdateCount, {
        one: "pending update",
        other: "pending updates",
      }),
    );
  }
  if (syncState.pendingAttachmentCount > 0) {
    const base = formatCount(syncState.pendingAttachmentCount, {
      one: "pending blob",
      other: "pending blobs",
    });
    details.push(
      syncState.pendingAttachmentBytes > 0
        ? `${base} (${formatByteLength(syncState.pendingAttachmentBytes)})`
        : base,
    );
  }
  if (syncState.lastError) {
    details.push(syncState.lastError);
  } else if (syncState.refusalCode) {
    details.push(formatSyncRefusalCode(syncState.refusalCode));
  }

  const label = getObjectSyncStateLabel(syncState);
  return details.length > 0 ? `${label}: ${details.join(", ")}` : label;
}

export function isAttentionSyncStatus(
  status: ContainerDocumentObjectSyncStatus,
): boolean {
  return status === "error" || status === "blocked";
}

function getObjectSyncGlyphTone(
  status: ContainerDocumentObjectSyncStatus,
): SyncGlyphTone {
  switch (status) {
    case "synced":
      return "synced";
    case "error":
      return "error";
    case "blocked":
      return "blocked";
    case "local-only":
    case "pending":
      return "pending";
  }
}

// A per-object sync indicator, drawn in the same dot/warning vocabulary as the
// footer tray. Shared by Explorer and Search results.
export function ObjectSyncStateBadge(params: {
  className?: string;
  online: boolean;
  syncState: ContainerDocumentObjectSyncState;
}) {
  const { className, online, syncState } = params;
  const title = getObjectSyncStateTitle(syncState, online);

  return (
    <span
      aria-label={title}
      className={classNames(
        "mini-app-item-sync-badge",
        className ?? "explorer-sync-badge",
      )}
      role="img"
      title={title}
    >
      <SyncGlyph tone={getObjectSyncGlyphTone(syncState.status)} />
    </span>
  );
}
