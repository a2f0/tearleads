import type { ContainerNode, EngineSliceView } from "@tearleads/client-sdk";
import {
  mapEngineContainersToExplorerNodes,
  mapEngineDocumentSummary,
} from "@tearleads/client-sdk/engine-workflows";
import type { EngineWasmContainerSummary } from "@tearleads/core/engine-wasm";
import {
  documentSummaryToFavoriteRow,
  type FavoriteDocumentRow,
  isHiddenFavoriteDocumentKind,
} from "../model/favoritesItemModel";
import type { FavoritesDocumentLoadState } from "../model/favoritesLoadMachine";

/**
 * The folders with the times that Explorer shows. The local times say when this
 * device first listed or last read a folder, so they stand in only until the
 * server has it.
 */
function mapFavoriteContainers(
  containers: ReadonlyArray<EngineWasmContainerSummary>,
): ReadonlyMap<string, ContainerNode> {
  const summaries = new Map(containers.map((item) => [item.id, item]));
  return new Map(
    mapEngineContainersToExplorerNodes(containers).map((node) => {
      const summary = summaries.get(node.id);
      return [
        node.id,
        {
          ...node,
          createdAt: summary?.serverCreatedAt ?? node.createdAt ?? null,
          updatedAt: summary?.serverUpdatedAt ?? node.updatedAt ?? null,
        },
      ];
    }),
  );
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
    nodesById: mapFavoriteContainers(slice.state.containers),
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
