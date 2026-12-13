import {
  type ContainerNode,
  createContainerDocumentObjectSyncState,
  type EngineSliceView,
} from "@tearleads/client-sdk";
import type { EngineWasmContainerSummary } from "@tearleads/core/engine-wasm";
import type { ContainerAccessLevel } from "@tearleads/crypto";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { mapEngineDocumentSummary } from "../../../providers/engine/engineDocumentQueries";
import {
  documentSummaryToFavoriteRow,
  type FavoriteDocumentRow,
  isHiddenFavoriteDocumentKind,
} from "../model/favoritesItemModel";
import type { FavoritesDocumentLoadState } from "../model/favoritesLoadMachine";

function parseAccessLevel(level: string): ContainerAccessLevel {
  return level === "admin" || level === "write" ? level : "read";
}

function mapEngineContainerToNode(
  container: EngineWasmContainerSummary,
): ContainerNode {
  return {
    createdAt: container.localCreatedAt ?? container.localUpdatedAt,
    effectiveAccessLevel: parseAccessLevel(container.effectiveAccessLevel),
    icon: container.icon ?? null,
    id: container.id,
    kind: "container",
    name: container.displayName ?? "",
    organizationId: container.organizationId,
    parentId: container.parentId,
    primaryDocumentId: container.primaryDocumentId ?? null,
    syncState: createContainerDocumentObjectSyncState({
      localOnly: container.syncState === "local-only",
    }),
    systemSlot:
      container.systemSlot && isContainerSystemSlot(container.systemSlot)
        ? container.systemSlot
        : null,
    updatedAt: container.localUpdatedAt,
  };
}

export function projectFavoritesEngineSlice(
  slice: EngineSliceView<"favorites"> | null,
): {
  readonly documentsByLocalId: ReadonlyMap<string, FavoriteDocumentRow>;
  readonly nodesById: ReadonlyMap<string, ContainerNode>;
  readonly ready: boolean;
} | null {
  if (!slice) return null;
  if (slice.status !== "ready") {
    return {
      documentsByLocalId: new Map(),
      nodesById: new Map(),
      ready: false,
    };
  }
  const nodesById = new Map<string, ContainerNode>();
  for (const container of slice.state.containers) {
    nodesById.set(container.id, mapEngineContainerToNode(container));
  }
  const documentsByLocalId = new Map<string, FavoriteDocumentRow>();
  for (const doc of slice.state.documents) {
    const summary = mapEngineDocumentSummary(doc);
    if (isHiddenFavoriteDocumentKind(summary.documentKind)) continue;
    documentsByLocalId.set(
      summary.id,
      documentSummaryToFavoriteRow({
        containerId: summary.containerId,
        summary,
        syncState: null,
      }),
    );
  }
  return {
    documentsByLocalId,
    nodesById,
    ready: true,
  };
}

export function resolveFavoritesLoadFlags(input: {
  readonly dbStatus: string;
  readonly documentLoadState: FavoritesDocumentLoadState;
  readonly documentLocalIdCount: number;
  readonly effectiveContainersReady: boolean;
  readonly engineFavoritesReady: boolean | null;
  readonly engineSliceError: string | null;
  readonly hasContainerFavorites: boolean;
  readonly isRefreshingContainers: boolean;
  readonly manualRefreshRevision: number | null;
  readonly revision: number;
}): {
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly isRefreshing: boolean;
} {
  const waitingForDocuments =
    input.documentLocalIdCount > 0 &&
    (input.engineFavoritesReady !== null
      ? !input.engineFavoritesReady
      : !input.effectiveContainersReady ||
        input.dbStatus !== "ready" ||
        input.documentLoadState.status === "idle" ||
        (input.documentLoadState.status === "loading" &&
          !input.documentLoadState.hasSettled));
  const error =
    input.engineSliceError ??
    (input.documentLoadState.status === "error"
      ? (input.documentLoadState.message ?? null)
      : null);
  return {
    error,
    isLoading:
      (input.hasContainerFavorites && !input.effectiveContainersReady) ||
      waitingForDocuments,
    isRefreshing:
      input.isRefreshingContainers ||
      (input.documentLoadState.status === "loading" &&
        (!input.documentLoadState.hasSettled ||
          input.revision === input.manualRefreshRevision)),
  };
}
