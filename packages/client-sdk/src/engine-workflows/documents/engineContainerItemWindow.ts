import type {
  EnginePendingWritesResult,
  EngineWasmContainerSummary,
  EngineWasmDocumentSummary,
} from "@tearleads/core/engine-wasm";
import type {
  ContainerDocumentQueries,
  ContainerDocumentSidebarRow,
  ContainerItemRow,
  ContainerItemSort,
} from "../../client";
import type { EngineClient } from "../../engine";
import {
  type ContainerDocumentObjectSyncState,
  createContainerDocumentObjectSyncState,
  syncedContainerDocumentObjectSyncState,
} from "../../workflows/container-contents/syncState";
import {
  leadingRefusalCode,
  parseSyncRefusalCode,
} from "./engineDocumentQueryMappers";

type ContainerItemWindow = Awaited<
  ReturnType<ContainerDocumentQueries["listContainerItemWindow"]>
>;
type ContainerDocumentSidebarWindow = Awaited<
  ReturnType<ContainerDocumentQueries["listContainerDocumentSidebarWindow"]>
>;

const MAX_WINDOW_LIMIT = 200;
const ENGINE_WINDOW_FETCH_LIMIT = 2000;

function clampWindowValue(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function clampWindowLimit(limit: number): number {
  return Math.min(MAX_WINDOW_LIMIT, clampWindowValue(limit));
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareAsciiNocase(left: string, right: string): number {
  return compareStrings(left.toLowerCase(), right.toLowerCase());
}

function compareNullableTimestamp(
  left: string | null,
  right: string | null,
  direction: "asc" | "desc",
): number {
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  if (left === right) return 0;
  const cmp = left < right ? -1 : 1;
  return direction === "desc" ? -cmp : cmp;
}

function buildDocumentSyncStateFromPending(
  doc: EngineWasmDocumentSummary,
  pending: EnginePendingWritesResult | null,
): ContainerDocumentObjectSyncState {
  const localOnly = !doc.documentId;
  if (!pending) {
    return localOnly
      ? createContainerDocumentObjectSyncState({ localOnly: true })
      : syncedContainerDocumentObjectSyncState;
  }
  const update = pending.queuedUpdates.find(
    (entry) => entry.appKind === "documents" && entry.localId === doc.localId,
  );
  const attachments = pending.pendingAttachments.filter(
    (entry) => entry.localId === doc.localId,
  );
  const intent = pending.localIntents.find(
    (entry) =>
      entry.localId === doc.localId ||
      (doc.documentId !== null && entry.subjectId === doc.documentId),
  );
  const refusalCode = leadingRefusalCode(
    parseSyncRefusalCode(update?.syncFailureCode),
    parseSyncRefusalCode(attachments[0]?.syncFailureCode),
    parseSyncRefusalCode(intent?.failureCode),
  );
  const blocked =
    refusalCode !== null ||
    intent?.syncStatus === "blocked" ||
    Boolean(update?.syncFailureMessage);
  const pendingAttachmentBytes = attachments.reduce(
    (sum, att) => sum + att.byteLength,
    0,
  );
  const pendingUpdateCount = update?.updateCount ?? 0;
  const hasPendingIntent = Boolean(intent);
  if (
    !localOnly &&
    !blocked &&
    !hasPendingIntent &&
    pendingUpdateCount === 0 &&
    attachments.length === 0
  ) {
    return syncedContainerDocumentObjectSyncState;
  }
  return createContainerDocumentObjectSyncState({
    blocked,
    hasPendingIntent,
    lastError: update?.syncFailureMessage ?? intent?.lastError ?? null,
    localOnly,
    pendingAttachmentBytes,
    pendingAttachmentCount: attachments.length,
    pendingUpdateCount,
    refusalCode,
  });
}

function buildContainerSyncStateFromSummary(
  summary: EngineWasmContainerSummary,
  pending: EnginePendingWritesResult | null,
): ContainerDocumentObjectSyncState {
  const localOnly = !summary.serverCreatedAt || !summary.metadataDocumentId;
  const update = pending?.queuedUpdates.find(
    (entry) =>
      entry.appKind === "container-metadata" && entry.localId === summary.id,
  );
  const intent = pending?.localIntents.find(
    (entry) => entry.subjectId === summary.id,
  );
  const refusalCode = leadingRefusalCode(
    parseSyncRefusalCode(update?.syncFailureCode),
    parseSyncRefusalCode(intent?.failureCode),
  );
  const blocked =
    summary.syncState === "blocked" ||
    refusalCode !== null ||
    intent?.syncStatus === "blocked" ||
    Boolean(update?.syncFailureMessage);
  const hasPendingIntent = summary.syncState === "pending" || Boolean(intent);
  const pendingUpdateCount = update?.updateCount ?? 0;
  if (!localOnly && !blocked && !hasPendingIntent && pendingUpdateCount === 0) {
    return syncedContainerDocumentObjectSyncState;
  }
  return createContainerDocumentObjectSyncState({
    blocked,
    hasPendingIntent,
    lastError: update?.syncFailureMessage ?? intent?.lastError ?? null,
    localOnly,
    pendingUpdateCount,
    refusalCode,
  });
}

function isContainerVisibleInParent(
  summary: EngineWasmContainerSummary,
  parentId: string,
  visibleSlots: ReadonlySet<string>,
  currentOrganizationId: string | null,
  visibleForeignNames: ReadonlySet<string>,
): boolean {
  if (summary.parentId !== parentId) return false;
  if (summary.displayName === null) return false;
  if (summary.systemSlot === null) return true;
  if (visibleSlots.has(summary.systemSlot)) return true;
  if (
    currentOrganizationId !== null &&
    visibleForeignNames.size > 0 &&
    summary.organizationId !== "" &&
    summary.organizationId !== currentOrganizationId &&
    visibleForeignNames.has(summary.displayName)
  ) {
    return true;
  }
  return false;
}

function mapEngineDocumentToItemRow(
  containerId: string | null,
  doc: EngineWasmDocumentSummary,
  pending: EnginePendingWritesResult | null,
): ContainerItemRow {
  const orgId = doc.organizationId || null;
  return {
    avatar: doc.avatar
      ? {
          byteLength: doc.avatar.byteLength,
          mimeType: doc.avatar.mimeType,
          storageKey: doc.avatar.storageKey,
        }
      : null,
    containerId: containerId ?? doc.containerId ?? null,
    createdAt: doc.createdAt ?? doc.updatedAt ?? null,
    documentId: doc.documentId,
    documentKind: doc.documentKind || "note",
    icon: doc.icon ?? null,
    itemKind: "document",
    localId: doc.localId,
    name: doc.title,
    ...(orgId !== null ? { organizationId: orgId } : {}),
    syncState: buildDocumentSyncStateFromPending(doc, pending),
    updatedAt: doc.updatedAt || null,
  };
}

function mapEngineContainerToItemRow(
  summary: EngineWasmContainerSummary,
  pending: EnginePendingWritesResult | null,
): ContainerItemRow {
  const orgId = summary.organizationId || null;
  return {
    createdAt: summary.serverCreatedAt ?? summary.localCreatedAt ?? null,
    icon: summary.icon ?? null,
    id: summary.id,
    itemKind: "container",
    name: summary.displayName ?? "",
    ...(orgId !== null ? { organizationId: orgId } : {}),
    syncState: buildContainerSyncStateFromSummary(summary, pending),
    updatedAt: summary.serverUpdatedAt ?? summary.localUpdatedAt ?? null,
  };
}

function itemRowSortId(row: ContainerItemRow): string {
  return row.itemKind === "container" ? row.id : row.localId;
}

function itemRowTypeSort(row: ContainerItemRow): string {
  return row.itemKind === "container" ? "folder" : row.documentKind;
}

function compareContainerItemRows(
  left: ContainerItemRow,
  right: ContainerItemRow,
  sort: ContainerItemSort,
): number {
  const dir = sort.direction === "desc" ? -1 : 1;
  const kindLeft = left.itemKind === "container" ? 0 : 1;
  const kindRight = right.itemKind === "container" ? 0 : 1;
  if (sort.key === "type") {
    return (
      compareAsciiNocase(itemRowTypeSort(left), itemRowTypeSort(right)) * dir ||
      compareAsciiNocase(left.name, right.name) ||
      kindLeft - kindRight ||
      compareStrings(itemRowSortId(left), itemRowSortId(right))
    );
  }
  if (sort.key === "created") {
    return (
      compareNullableTimestamp(
        left.createdAt,
        right.createdAt,
        sort.direction,
      ) ||
      compareAsciiNocase(left.name, right.name) ||
      compareStrings(itemRowSortId(left), itemRowSortId(right))
    );
  }
  if (sort.key === "modified") {
    return (
      compareNullableTimestamp(
        left.updatedAt,
        right.updatedAt,
        sort.direction,
      ) ||
      compareAsciiNocase(left.name, right.name) ||
      compareStrings(itemRowSortId(left), itemRowSortId(right))
    );
  }
  return (
    kindLeft - kindRight ||
    compareAsciiNocase(left.name, right.name) * dir ||
    compareAsciiNocase(itemRowTypeSort(left), itemRowTypeSort(right)) ||
    compareStrings(itemRowSortId(left), itemRowSortId(right))
  );
}

function filterOrphanedDocumentsForScope(
  docs: ReadonlyArray<EngineWasmDocumentSummary>,
  pending: EnginePendingWritesResult | null,
  input: {
    readonly accessibleOrganizationIds?: ReadonlyArray<string> | undefined;
    readonly currentOrganizationId?: string | null | undefined;
  },
): ReadonlyArray<EngineWasmDocumentSummary> {
  if (!pending || pending.orphanedDocumentIds.length === 0) return [];
  const orphanIds = new Set(pending.orphanedDocumentIds);
  const accessible = input.accessibleOrganizationIds?.length
    ? new Set(input.accessibleOrganizationIds)
    : input.currentOrganizationId
      ? new Set([input.currentOrganizationId])
      : null;
  return docs.filter((doc) => {
    if (!orphanIds.has(doc.localId)) return false;
    if (!accessible || !doc.organizationId) return true;
    return accessible.has(doc.organizationId);
  });
}

function collectNonOrphanedContainerItems(input: {
  readonly allDocs: ReadonlyArray<EngineWasmDocumentSummary>;
  readonly containerId: string;
  readonly containers: ReadonlyArray<EngineWasmContainerSummary>;
  readonly currentOrganizationId?: string | null | undefined;
  readonly pending: EnginePendingWritesResult | null;
  readonly visibleForeignSystemContainerNames?:
    | ReadonlyArray<string>
    | undefined;
  readonly visibleSystemSlots?: ReadonlyArray<string> | undefined;
}): ContainerItemRow[] {
  const items: ContainerItemRow[] = [];
  const visibleSlots = new Set<string>(input.visibleSystemSlots ?? []);
  const currentOrgId = input.currentOrganizationId || null;
  const visibleForeignNames = new Set<string>(
    currentOrgId ? (input.visibleForeignSystemContainerNames ?? []) : [],
  );
  for (const summary of input.containers) {
    if (
      isContainerVisibleInParent(
        summary,
        input.containerId,
        visibleSlots,
        currentOrgId,
        visibleForeignNames,
      )
    ) {
      items.push(mapEngineContainerToItemRow(summary, input.pending));
    }
  }
  for (const doc of input.allDocs) {
    items.push(
      mapEngineDocumentToItemRow(input.containerId, doc, input.pending),
    );
  }
  return items;
}

export async function listEngineContainerItemWindow(
  client: EngineClient,
  input: Parameters<ContainerDocumentQueries["listContainerItemWindow"]>[0],
): Promise<ContainerItemWindow> {
  const limit = clampWindowLimit(input.limit);
  const offset = clampWindowValue(input.offset);
  const orphaned = input.containerId === null;

  const [containersRes, docsRes, pendingRes] = await Promise.all([
    orphaned
      ? Promise.resolve(null)
      : client.dispatch({ method: "listContainers" }),
    client.dispatch({
      method: "listAllDocuments",
      options: {
        ...(input.containerId !== null
          ? { containerId: input.containerId }
          : {}),
        limit: ENGINE_WINDOW_FETCH_LIMIT,
        requireHydrated: true,
      },
    }),
    client.dispatch({ method: "listPendingWrites" }),
  ]);

  const pending =
    pendingRes.kind === "pendingWrites" ? pendingRes.result : null;
  const allDocs =
    docsRes.kind === "allDocuments" ? docsRes.result.documents : [];
  const items =
    input.containerId === null
      ? filterOrphanedDocumentsForScope(allDocs, pending, input).map((doc) =>
          mapEngineDocumentToItemRow(null, doc, pending),
        )
      : collectNonOrphanedContainerItems({
          allDocs,
          containerId: input.containerId,
          containers:
            containersRes?.kind === "containers"
              ? containersRes.containers
              : [],
          currentOrganizationId: input.currentOrganizationId,
          pending,
          visibleForeignSystemContainerNames:
            input.visibleForeignSystemContainerNames,
          visibleSystemSlots: input.visibleSystemSlots,
        });

  items.sort((left, right) =>
    compareContainerItemRows(left, right, input.sort),
  );
  return {
    rows: items.slice(offset, offset + limit),
    totalCount: items.length,
  };
}

export async function listEngineContainerDocumentSidebarWindow(
  client: EngineClient,
  input: Parameters<
    ContainerDocumentQueries["listContainerDocumentSidebarWindow"]
  >[0],
): Promise<ContainerDocumentSidebarWindow> {
  const limit = clampWindowLimit(input.limit);
  const offset = clampWindowValue(input.offset);
  const orphaned = input.containerId === null;

  const [docsRes, pendingRes] = await Promise.all([
    client.dispatch({
      method: "listAllDocuments",
      options: {
        ...(input.containerId !== null
          ? { containerId: input.containerId }
          : {}),
        ...(input.documentKind !== undefined
          ? { documentKind: input.documentKind }
          : {}),
        limit: ENGINE_WINDOW_FETCH_LIMIT,
        requireHydrated: true,
        sort: "updated_desc",
      },
    }),
    client.dispatch({ method: "listPendingWrites" }),
  ]);

  const pending =
    pendingRes.kind === "pendingWrites" ? pendingRes.result : null;
  const rawDocs =
    docsRes.kind === "allDocuments" ? docsRes.result.documents : [];
  const filteredDocs = orphaned
    ? filterOrphanedDocumentsForScope(rawDocs, pending, input)
    : rawDocs;

  const rows: ContainerDocumentSidebarRow[] = filteredDocs.map((doc) => {
    const orgId = doc.organizationId || null;
    return {
      containerId: input.containerId ?? doc.containerId ?? null,
      documentId: doc.documentId,
      documentKind: doc.documentKind || "note",
      icon: doc.icon ?? null,
      localId: doc.localId,
      ...(orgId !== null ? { organizationId: orgId } : {}),
      syncState: buildDocumentSyncStateFromPending(doc, pending),
      title: doc.title,
      updatedAt: doc.updatedAt || null,
    };
  });

  rows.sort(
    (left, right) =>
      compareNullableTimestamp(left.updatedAt, right.updatedAt, "desc") ||
      compareAsciiNocase(left.title, right.title) ||
      compareStrings(left.localId, right.localId),
  );

  return {
    rows: rows.slice(offset, offset + limit),
    totalCount: rows.length,
  };
}
