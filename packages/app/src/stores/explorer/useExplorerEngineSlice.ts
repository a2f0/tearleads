import type {
  ContainerNode,
  EngineSliceParamsMap,
  EngineSliceView,
} from "@tearleads/client-sdk";
import { mapEngineContainersToExplorerNodes } from "@tearleads/client-sdk/engine-workflows";
import { useMemo } from "react";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

function useExplorerEngineSlice(
  params?: EngineSliceParamsMap["explorer"],
): EngineSliceView<"explorer"> | null {
  return useOptionalEngineSlice("explorer", params);
}

/**
 * Projects a ready Rust `"explorer"` slice into `ContainerNode` entries,
 * overlaying metadata from `legacyNodes` when present.
 */
export function useProjectEngineExplorerNodes(
  engineSlice: EngineSliceView<"explorer"> | null,
  legacyNodes: ReadonlyArray<ContainerNode>,
): ReadonlyArray<ContainerNode> | null {
  const legacyNodesById = useMemo(
    () => new Map(legacyNodes.map((node) => [node.id, node])),
    [legacyNodes],
  );
  return useMemo(
    () =>
      engineSlice?.status === "ready"
        ? mapEngineContainersToExplorerNodes(engineSlice.state.containers, {
            legacyNodesById,
          })
        : null,
    [engineSlice, legacyNodesById],
  );
}

/**
 * Subscribes to the cross-organization Rust `"explorer"` slice and projects
 * its ready containers against `legacyNodes`. Shared by `ExplorerProvider` and
 * `useExplorerVisibleContainerIds` so both read the same container set.
 */
export function useExplorerEngineNodes(
  containerId: string | null | undefined,
  legacyNodes: ReadonlyArray<ContainerNode>,
): {
  readonly engineNodes: ReadonlyArray<ContainerNode> | null;
  readonly engineSlice: EngineSliceView<"explorer"> | null;
} {
  // Explorer shows containers across all accessible organizations (including
  // foreign-organization containers shared directly or through a group), so
  // the slice subscription must not filter by the caller's active org.
  const explorerSliceParams = useMemo<EngineSliceParamsMap["explorer"]>(
    () => (containerId ? { containerId } : {}),
    [containerId],
  );
  const engineSlice = useExplorerEngineSlice(explorerSliceParams);
  const engineNodes = useProjectEngineExplorerNodes(engineSlice, legacyNodes);
  return { engineNodes, engineSlice };
}
