import { DEFAULT_DOCUMENT_KIND } from "../../../data/documents/documentConstants";
import type { StoredDocumentKind } from "../../../data/documents/documentKinds";
import type { DocumentSummary } from "../../../data/documents/documentSummary";
import { normalizeEffectiveAccessLevel } from "../../../data/keying/accessLevel";
import { readDocumentListAvatar } from "../../../data/persistence/container-contents/documentAvatarColumn";
import {
  readRowNonEmptyString,
  readRowNumber,
  readRowString,
} from "../../../data/sqlite/rows/sqlRowReaders";
import { parseSyncRefusalCode } from "../../../data/sync/syncAttention";
import {
  type ContainerDocumentObjectSyncState,
  createContainerDocumentObjectSyncState,
} from "../syncState";
import type { ContainerDocumentSidebarRow, ContainerItemRow } from "./types";

export function compareContainerContentsDocumentSummaries(
  left: DocumentSummary,
  right: DocumentSummary,
): number {
  if (right.updatedAt !== left.updatedAt) {
    return right.updatedAt > left.updatedAt ? 1 : -1;
  }

  if (right.id !== left.id) {
    return right.id > left.id ? 1 : -1;
  }

  return 0;
}

function parseContainerContentsContainerItemDocumentKind(
  value: unknown,
): StoredDocumentKind {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : DEFAULT_DOCUMENT_KIND;
}

function hasPendingLocalTimestamp(
  row: Record<string, unknown>,
  localUpdatedAtKey: string,
  serverUpdatedAtKey: string,
): boolean {
  const localUpdatedAt = readRowNonEmptyString(row, localUpdatedAtKey);
  const serverUpdatedAt = readRowNonEmptyString(row, serverUpdatedAtKey);

  return (
    localUpdatedAt !== null &&
    (serverUpdatedAt === null || localUpdatedAt > serverUpdatedAt)
  );
}

function readContainerDocumentObjectSyncState(
  row: Record<string, unknown>,
  options: {
    localOnly: boolean;
    localTimestampPending?: boolean | undefined;
  },
): ContainerDocumentObjectSyncState {
  return createContainerDocumentObjectSyncState({
    blocked: readRowNumber(row, "sync_blocked") !== 0,
    hasPendingIntent: readRowNumber(row, "has_pending_intent") !== 0,
    lastError: readRowNonEmptyString(row, "sync_last_error"),
    localOnly: options.localOnly,
    pendingAttachmentBytes: readRowNumber(row, "pending_attachment_bytes"),
    pendingAttachmentCount: readRowNumber(row, "pending_attachment_count"),
    pendingUpdateCount: Math.max(
      readRowNumber(row, "pending_update_count"),
      options.localTimestampPending ? 1 : 0,
    ),
    refusalCode: parseSyncRefusalCode(
      readRowNonEmptyString(row, "sync_refusal_code"),
    ),
  });
}

export function mapContainerItemRow(
  containerId: string | null,
  row: Record<string, unknown>,
): ContainerItemRow {
  const itemKind = readRowString(row, "item_kind");
  if (itemKind === "container") {
    const organizationId = readRowNonEmptyString(row, "organization_id");
    return {
      createdAt: readRowNonEmptyString(row, "created_at"),
      id: readRowString(row, "item_id"),
      icon: readRowNonEmptyString(row, "icon"),
      itemKind: "container",
      name: readRowString(row, "name"),
      ...(organizationId !== null ? { organizationId } : {}),
      syncState: mapContainerContentsContainerSyncStateRow(row),
      updatedAt: readRowNonEmptyString(row, "updated_at"),
    };
  }

  const organizationId = readRowNonEmptyString(row, "organization_id");
  return {
    avatar: readDocumentListAvatar(row),
    containerId,
    createdAt: readRowNonEmptyString(row, "created_at"),
    documentId: readRowNonEmptyString(row, "document_id"),
    documentKind: parseContainerContentsContainerItemDocumentKind(
      readRowString(row, "document_kind"),
    ),
    icon: readRowNonEmptyString(row, "icon"),
    itemKind: "document",
    localId: readRowString(row, "item_id"),
    name: readRowString(row, "name"),
    ...(organizationId !== null ? { organizationId } : {}),
    syncState: readContainerDocumentObjectSyncState(row, {
      localOnly: !readRowNonEmptyString(row, "document_id"),
    }),
    updatedAt: readRowNonEmptyString(row, "updated_at"),
  };
}

export function readContainerContentsContainerItemCount(
  row: Record<string, unknown>,
): number {
  return readRowNumber(row, "total_count");
}

export function mapContainerDocumentSidebarRow(
  row: Record<string, unknown>,
): ContainerDocumentSidebarRow {
  const organizationId = readRowNonEmptyString(row, "organization_id");
  return {
    containerId: readRowNonEmptyString(row, "container_id"),
    documentId: readRowNonEmptyString(row, "document_id"),
    documentKind: parseContainerContentsContainerItemDocumentKind(
      readRowString(row, "document_kind"),
    ),
    icon: readRowNonEmptyString(row, "icon"),
    localId: readRowString(row, "local_id"),
    ...(organizationId !== null ? { organizationId } : {}),
    syncState: readContainerDocumentObjectSyncState(row, {
      localOnly: !readRowNonEmptyString(row, "document_id"),
    }),
    title: readRowString(row, "title"),
    updatedAt: readRowNonEmptyString(row, "updated_at"),
  };
}

export function mapContainerContentsDocumentSummaryRow(
  row: Record<string, unknown>,
): DocumentSummary | null {
  const localId = readRowString(row, "local_id");
  if (localId.length === 0) {
    return null;
  }

  const avatar = readDocumentListAvatar(row);
  return {
    accessStateHash: readRowNonEmptyString(row, "access_state_hash"),
    ...(avatar ? { avatar } : {}),
    effectiveAccessLevel: normalizeEffectiveAccessLevel(
      readRowNonEmptyString(row, "effective_access_level"),
    ),
    id: localId,
    containerId: readRowNonEmptyString(row, "container_id"),
    documentId: readRowNonEmptyString(row, "document_id"),
    documentKind: parseContainerContentsContainerItemDocumentKind(
      readRowString(row, "document_kind"),
    ),
    icon: readRowNonEmptyString(row, "icon"),
    title: readRowString(row, "title"),
    updatedAt: readRowString(row, "updated_at"),
  };
}

export function mapContainerContentsContainerSyncStateRow(
  row: Record<string, unknown>,
): ContainerDocumentObjectSyncState {
  return readContainerDocumentObjectSyncState(row, {
    localOnly:
      !readRowNonEmptyString(row, "server_created_at") ||
      !readRowNonEmptyString(row, "metadata_document_id"),
    localTimestampPending: hasPendingLocalTimestamp(
      row,
      "local_updated_at",
      "server_updated_at",
    ),
  });
}

export function mapContainerContentsDocumentSyncStateRow(
  row: Record<string, unknown>,
): ContainerDocumentObjectSyncState {
  return readContainerDocumentObjectSyncState(row, {
    localOnly: !readRowNonEmptyString(row, "document_id"),
  });
}
