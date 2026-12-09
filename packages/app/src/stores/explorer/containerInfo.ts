import type { ContainerInfo, ContainerNode } from "@tearleads/client-sdk";
import { useCallback, useMemo } from "react";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../providers/sdk/TearleadsProvider";

export function useExplorerContainerInfoLoader(input: {
  readonly appData: Pick<RuntimeSnapshot, "auth" | "state">;
  readonly nodes: ReadonlyArray<ContainerNode>;
}): (containerId: string) => Promise<ContainerInfo> {
  const { appData, nodes } = input;
  const { containerContents } = useTearleads();
  const nodesById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );

  const { isAuthenticated } = appData.auth;
  const { online } = appData.state;

  return useCallback(
    (containerId: string) => {
      const node = nodesById.get(containerId);
      return containerContents.loadContainerInfo({
        containerId,
        parentId: node?.parentId ?? null,
        remoteInfoMode: isAuthenticated && online ? "if-synced" : "never",
      });
    },
    [containerContents, isAuthenticated, nodesById, online],
  );
}
