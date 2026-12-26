import type {
  EngineItemSyncState,
  EngineListItemWindowInput,
  EngineListItemWindowResult,
  EngineWasmDocumentSummary,
  EngineWindowItem,
} from "@tearleads/core/engine-wasm";
import type { ContainerDocumentQueries, ContainerItemRow } from "../../client";
import { parseSyncAttentionCategory } from "../../data/sync/syncAttention";
import type { EngineClient } from "../../engine";
import {
  type ContainerDocumentObjectSyncState,
  createContainerDocumentObjectSyncState,
} from "../../workflows/container-contents/syncState";
import { storedRefusal } from "./engineDocumentSyncState";

type ContainerItemWindow = Awaited<
  ReturnType<ContainerDocumentQueries["listContainerItemWindow"]>
>;
type ContainerDocumentSidebarWindow = Awaited<
  ReturnType<ContainerDocumentQueries["listContainerDocumentSidebarWindow"]>
>;

const MAX_ITEM_WINDOW_LIMIT = 200;

function wholeNumber(value: number, max = Number.MAX_SAFE_INTEGER): number {
  return Number.isFinite(value)
    ? Math.min(max, Math.max(0, Math.floor(value)))
    : 0;
}

function shownSyncState(
  state: EngineItemSyncState,
): ContainerDocumentObjectSyncState {
  const refusal = storedRefusal(state.refusalCode, state.lastError);
  return createContainerDocumentObjectSyncState({
    ...state,
    ...refusal,
    category:
      refusal.refusalCode !== null || refusal.lastError !== null
        ? parseSyncAttentionCategory(state.category)
        : null,
  });
}

/** What the rows of both lists show of a document. */
function documentFields(
  containerId: string | null,
  document: EngineWasmDocumentSummary,
  syncState: EngineItemSyncState,
) {
  return {
    containerId: containerId ?? document.containerId ?? null,
    documentId: document.documentId,
    documentKind: document.documentKind || "note",
    icon: document.icon ?? null,
    localId: document.localId,
    ...(document.organizationId
      ? { organizationId: document.organizationId }
      : {}),
    syncState: shownSyncState(syncState),
    updatedAt: document.updatedAt || null,
  };
}

function itemRow(
  containerId: string | null,
  item: EngineWindowItem,
): ContainerItemRow {
  if (item.kind === "document") {
    const { document } = item;
    return {
      ...documentFields(containerId, document, item.syncState),
      avatar: document.avatar
        ? {
            byteLength: document.avatar.byteLength,
            mimeType: document.avatar.mimeType,
            storageKey: document.avatar.storageKey,
          }
        : null,
      createdAt: document.createdAt ?? document.updatedAt ?? null,
      itemKind: "document",
      name: document.title,
    };
  }
  const { folder } = item;
  return {
    createdAt: folder.serverCreatedAt ?? folder.localCreatedAt ?? null,
    icon: folder.icon ?? null,
    id: folder.id,
    itemKind: "container",
    name: folder.displayName ?? "",
    ...(folder.organizationId ? { organizationId: folder.organizationId } : {}),
    syncState: shownSyncState(item.syncState),
    updatedAt: folder.serverUpdatedAt ?? folder.localUpdatedAt ?? null,
  };
}

async function listItemWindow(
  client: EngineClient,
  input: EngineListItemWindowInput,
): Promise<EngineListItemWindowResult> {
  const response = await client.dispatch({
    input: {
      ...input,
      limit: wholeNumber(input.limit, MAX_ITEM_WINDOW_LIMIT),
      offset: wholeNumber(input.offset),
    },
    method: "listItemWindow",
  });
  return response.kind === "itemWindow"
    ? response.result
    : { items: [], totalCount: 0 };
}

export async function listEngineContainerItemWindow(
  client: EngineClient,
  input: Parameters<ContainerDocumentQueries["listContainerItemWindow"]>[0],
): Promise<ContainerItemWindow> {
  const { items, totalCount } = await listItemWindow(client, {
    accessibleOrganizationIds: input.accessibleOrganizationIds ?? [],
    containerId: input.containerId,
    currentOrganizationId: input.currentOrganizationId || null,
    limit: input.limit,
    offset: input.offset,
    sort: input.sort,
    visibleForeignNames: input.visibleForeignSystemContainerNames ?? [],
    visibleSystemSlots: input.visibleSystemSlots ?? [],
  });
  return {
    rows: items.map((item) => itemRow(input.containerId, item)),
    totalCount,
  };
}

/** The documents alone, the last changed first. */
export async function listEngineContainerDocumentSidebarWindow(
  client: EngineClient,
  input: Parameters<
    ContainerDocumentQueries["listContainerDocumentSidebarWindow"]
  >[0],
): Promise<ContainerDocumentSidebarWindow> {
  const { items, totalCount } = await listItemWindow(client, {
    accessibleOrganizationIds: input.accessibleOrganizationIds ?? [],
    containerId: input.containerId,
    currentOrganizationId: input.currentOrganizationId || null,
    ...(input.documentKind !== undefined
      ? { documentKind: input.documentKind }
      : {}),
    documentsOnly: true,
    limit: input.limit,
    offset: input.offset,
    sort: { direction: "desc", key: "modified" },
  });
  return {
    rows: items.flatMap((item) =>
      item.kind === "document"
        ? {
            ...documentFields(input.containerId, item.document, item.syncState),
            title: item.document.title,
          }
        : [],
    ),
    totalCount,
  };
}
