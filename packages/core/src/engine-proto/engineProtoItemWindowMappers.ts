import type {
  EngineItemSyncState,
  EngineListItemWindowInput,
  EngineListItemWindowResult,
  EngineWindowItem,
} from "../engine/engineItemWindow";
import {
  type ItemSyncState,
  ItemWindowSort,
  type ListItemWindowResponse,
  type WindowItem,
} from "../generated/tearleads/engine/v1/item_window_pb";
import { mapContainerSummary } from "./engineProtoContainerMappers";
import {
  mapDocumentSummary,
  toRequiredBigInt,
} from "./engineProtoDocumentShared";
import { toRequiredUint32 } from "./engineProtoSyncMappers";

const SORTS = {
  created: ItemWindowSort.CREATED,
  modified: ItemWindowSort.MODIFIED,
  name: ItemWindowSort.NAME,
  type: ItemWindowSort.TYPE,
} as const;

export function buildListItemWindowRequest(input: EngineListItemWindowInput) {
  return {
    accessibleOrganizationIds: [...(input.accessibleOrganizationIds ?? [])],
    ...(input.containerId !== null ? { containerId: input.containerId } : {}),
    ...(input.currentOrganizationId !== undefined &&
    input.currentOrganizationId !== null
      ? { currentOrganizationId: input.currentOrganizationId }
      : {}),
    descending: input.sort.direction === "desc",
    ...(input.documentKind !== undefined
      ? { documentKind: input.documentKind }
      : {}),
    documentsOnly: input.documentsOnly === true,
    limit: toRequiredUint32(input.limit, "limit"),
    offset: toRequiredBigInt(input.offset, "offset", true),
    sort: SORTS[input.sort.key],
    visibleForeignNames: [...(input.visibleForeignNames ?? [])],
    visibleSystemSlots: [...(input.visibleSystemSlots ?? [])],
  };
}

function mapItemSyncState(state: ItemSyncState): EngineItemSyncState {
  return {
    blocked: state.blocked,
    category: state.category ?? null,
    hasPendingIntent: state.hasPendingIntent,
    lastError: state.lastError ?? null,
    localOnly: state.localOnly,
    pendingAttachmentBytes: Number(state.pendingAttachmentBytes),
    pendingAttachmentCount: state.pendingAttachmentCount,
    pendingUpdateCount: Number(state.pendingUpdateCount),
    refusalCode: state.refusalCode ?? null,
  };
}

function mapWindowItem({ item, syncState }: WindowItem): EngineWindowItem {
  if (item.case === undefined || syncState === undefined) {
    throw new Error("EngineQueryService/ListItemWindow sent an empty item");
  }
  const state = mapItemSyncState(syncState);
  return item.case === "folder"
    ? {
        folder: mapContainerSummary(item.value),
        kind: "folder",
        syncState: state,
      }
    : {
        document: mapDocumentSummary(item.value),
        kind: "document",
        syncState: state,
      };
}

export function mapListItemWindowResponse(
  res: ListItemWindowResponse,
): EngineListItemWindowResult {
  return {
    items: res.items.map(mapWindowItem),
    totalCount: Number(res.totalCount),
  };
}
