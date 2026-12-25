import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerContentsStore, ContainerNode } from "../../client";
import type { EngineClient } from "../../engine";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import { mapEngineProjectionContainerToNode } from "./engineContainerMappers";

export interface EngineContainerOpsContext {
  readonly client: EngineClient;
  readonly findFreshNodeOrFallback: (
    containerId: string,
    fallback: ContainerNode,
  ) => Promise<ContainerNode>;
  readonly getApiBaseUrl: () => string | undefined;
  readonly getNodes: () => ReadonlyArray<ContainerNode>;
  readonly getReady: () => boolean;
  readonly getRuntime: () => ContainerContentsStoreRuntime;
  readonly logError: (message: string, error: unknown) => void;
  readonly refreshLocalContainers: () => Promise<void>;
}

/** System folders are made in a root the engine verified, or a local one. */
function resolveSystemContainerRootTarget(
  nodes: ReadonlyArray<ContainerNode>,
  runtime: ContainerContentsStoreRuntime,
): { readonly organizationId: string; readonly parentId: string } | null {
  const parentId = runtime.state.documentContainerId ?? null;
  const root = nodes.find((node) => node.id === parentId);
  return parentId === null || !root
    ? null
    : { organizationId: root.organizationId, parentId };
}

export async function ensureEngineSystemContainer(
  ctx: EngineContainerOpsContext,
  systemSlot: ContainerSystemSlot,
  name: string,
  options?: Parameters<ContainerContentsStore["ensureSystemContainer"]>[2],
): Promise<ContainerNode | null> {
  const trimmedName = name.trim();
  if (trimmedName.length === 0) return null;
  try {
    if (!ctx.getReady()) await ctx.refreshLocalContainers();
    const runtime = ctx.getRuntime();
    let target = resolveSystemContainerRootTarget(ctx.getNodes(), runtime);
    if (!target && runtime.state.documentContainerId) {
      await ctx.refreshLocalContainers();
      target = resolveSystemContainerRootTarget(ctx.getNodes(), runtime);
    }
    if (!target) return null;
    const deferRemoteSync = options?.deferRemoteSync === true;
    const userId = runtime.auth.userId ?? undefined;
    const response = await ctx.client.dispatch({
      method: "ensureSystemContainer",
      params: {
        deferRemoteSync,
        ...(options?.icon !== undefined ? { icon: options.icon } : {}),
        ...(options?.localCopyId !== undefined
          ? { localCopyId: options.localCopyId }
          : {}),
        name: trimmedName,
        organizationId: target.organizationId,
        parentId: target.parentId,
        promoteLocalOnly: !deferRemoteSync,
        systemSlot,
        ...(userId ? { userId } : {}),
      },
    });
    if (response.kind !== "systemContainerEnsured") return null;
    const fallback = mapEngineProjectionContainerToNode(
      response.result.container,
    );
    if (
      !response.result.created &&
      !response.result.promoted &&
      !response.result.intentEnqueued &&
      !response.result.metadataUpdated &&
      !response.result.documentsMoved
    ) {
      return ctx.getNodes().find((node) => node.id === fallback.id) ?? fallback;
    }
    return ctx.findFreshNodeOrFallback(fallback.id, fallback);
  } catch (error) {
    ctx.logError("Failed to ensure system container in engine", error);
    return null;
  }
}
