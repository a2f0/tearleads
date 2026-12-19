import type { ContainerContentsStore, ContainerNode } from "../../client";
import { UnverifiedUserIdentityError } from "../../data/trustedUserIdentity/admission";
import { waitForHttpSlotFree } from "../engineRemoteWorkflowMatch";
import {
  runEngineContainerDeletePurge,
  runEngineRefreshRootLane,
} from "../org/engineContainerRemoteWorkflow";
import {
  runEngineShareContainerWithGroup,
  runEngineShareContainerWithUser,
} from "../org/engineContainerShareWorkflow";
import { mapEngineProjectionContainerToNode } from "./engineContainerMappers";
import {
  type EngineContainerOpsContext,
  ensureEngineSystemContainer,
  reslotEngineLocalSystemContainer,
} from "./engineSystemContainerOps";

export type { EngineContainerOpsContext } from "./engineSystemContainerOps";

async function createEngineChild(
  ctx: EngineContainerOpsContext,
  parentId: string,
  name: string,
  options?: { readonly id?: string | undefined },
): Promise<ContainerNode | null> {
  const trimmedName = name.trim();
  if (trimmedName.length === 0) return null;
  try {
    const runtime = ctx.getRuntime();
    const parentNode = ctx.getNodes().find((node) => node.id === parentId);
    const organizationId =
      parentNode?.organizationId ??
      runtime.auth.organizationId ??
      runtime.auth.defaultOrganizationId ??
      undefined;
    const userId = runtime.auth.userId ?? undefined;
    const response = await ctx.client.dispatch({
      method: "createChildContainer",
      params: {
        ...(options?.id ? { containerId: options.id } : {}),
        name: trimmedName,
        ...(organizationId ? { organizationId } : {}),
        parentId,
        ...(userId ? { userId } : {}),
      },
    });
    if (response.kind !== "childContainerCreated") return null;
    const fallback = mapEngineProjectionContainerToNode(
      response.result.container,
    );
    return ctx.findFreshNodeOrFallback(fallback.id, fallback);
  } catch (error) {
    ctx.logError("Failed to create child container in engine", error);
    return null;
  }
}

async function updateEngineContainerMetadata(
  ctx: EngineContainerOpsContext,
  containerId: string,
  action: () => Promise<
    | {
        readonly kind: "containerMetadataUpdated";
        readonly result: {
          readonly container: Parameters<
            typeof mapEngineProjectionContainerToNode
          >[0];
        };
      }
    | {
        readonly kind: "containerMoved";
        readonly result: {
          readonly container: Parameters<
            typeof mapEngineProjectionContainerToNode
          >[0];
        };
      }
    | {
        readonly kind: "containerPrimaryDocumentUpdated";
        readonly result: {
          readonly container: Parameters<
            typeof mapEngineProjectionContainerToNode
          >[0];
        };
      }
    | { readonly kind: string }
  >,
  expectedKind:
    | "containerMetadataUpdated"
    | "containerMoved"
    | "containerPrimaryDocumentUpdated",
  errorMessage: string,
): Promise<ContainerNode | null> {
  try {
    const response = await action();
    if (response.kind !== expectedKind || !("result" in response)) return null;
    const previous = ctx.getNodes().find((node) => node.id === containerId);
    return ctx.findFreshNodeOrFallback(
      containerId,
      mapEngineProjectionContainerToNode(response.result.container, previous),
    );
  } catch (error) {
    ctx.logError(errorMessage, error);
    return null;
  }
}

async function cancelEngineContainerMove(
  ctx: EngineContainerOpsContext,
  containerId: string,
): Promise<boolean> {
  try {
    const res = await ctx.client.dispatch({
      containerId,
      method: "cancelContainerMove",
    });
    if (res.kind !== "containerMoveCancelled") return false;
    await ctx.refreshLocalContainers();
    return res.result.cancelled;
  } catch (error) {
    ctx.logError("Failed to cancel container move in engine", error);
    return false;
  }
}

async function discardEngineBlockedCreate(
  ctx: EngineContainerOpsContext,
  containerId: string,
): Promise<boolean> {
  try {
    const res = await ctx.client.dispatch({
      containerId,
      method: "discardBlockedContainerCreate",
    });
    if (res.kind !== "blockedContainerCreateDiscarded") return false;
    await ctx.refreshLocalContainers();
    return res.result.discarded;
  } catch (error) {
    ctx.logError("Failed to discard blocked container create in engine", error);
    return false;
  }
}

function isContainerMutationInFlightError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return (
    message.includes("container_create_in_flight") ||
    message.includes("container_move_in_flight")
  );
}

async function dispatchMoveContainerWithRetry(
  client: EngineContainerOpsContext["client"],
  containerId: string,
  parentId: string,
) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return await client.dispatch({
        containerId,
        method: "moveContainer",
        targetParentId: parentId,
      });
    } catch (error: unknown) {
      if (!isContainerMutationInFlightError(error) || attempt === 19) {
        throw error;
      }
      await waitForHttpSlotFree(client, undefined);
    }
  }
  return client.dispatch({
    containerId,
    method: "moveContainer",
    targetParentId: parentId,
  });
}

function createEngineContainerMetadataOps(
  ctx: EngineContainerOpsContext,
): Pick<
  ContainerContentsStore,
  | "cancelContainerMove"
  | "discardBlockedContainerCreate"
  | "moveContainer"
  | "renameContainer"
  | "setContainerIcon"
  | "setContainerPrimaryDocument"
> {
  const userIdOf = () => ctx.getRuntime().auth.userId ?? undefined;

  return {
    cancelContainerMove: (containerId) =>
      cancelEngineContainerMove(ctx, containerId),
    discardBlockedContainerCreate: (containerId) =>
      discardEngineBlockedCreate(ctx, containerId),
    moveContainer: (containerId, parentId) =>
      updateEngineContainerMetadata(
        ctx,
        containerId,
        () => dispatchMoveContainerWithRetry(ctx.client, containerId, parentId),
        "containerMoved",
        "Failed to move container in engine",
      ),
    renameContainer(containerId, name) {
      const trimmedName = name.trim();
      if (trimmedName.length === 0) return Promise.resolve(null);
      const userId = userIdOf();
      return updateEngineContainerMetadata(
        ctx,
        containerId,
        () =>
          ctx.client.dispatch({
            method: "renameContainer",
            params: {
              containerId,
              name: trimmedName,
              ...(userId ? { userId } : {}),
            },
          }),
        "containerMetadataUpdated",
        "Failed to rename container in engine",
      );
    },
    setContainerIcon(containerId, icon) {
      const userId = userIdOf();
      return updateEngineContainerMetadata(
        ctx,
        containerId,
        () =>
          ctx.client.dispatch({
            method: "setContainerIcon",
            params: { containerId, icon, ...(userId ? { userId } : {}) },
          }),
        "containerMetadataUpdated",
        "Failed to set container icon in engine",
      );
    },
    setContainerPrimaryDocument(containerId, documentId) {
      const userId = userIdOf();
      return updateEngineContainerMetadata(
        ctx,
        containerId,
        () =>
          ctx.client.dispatch({
            method: "setContainerPrimaryDocument",
            params: { containerId, documentId, ...(userId ? { userId } : {}) },
          }),
        "containerPrimaryDocumentUpdated",
        "Failed to set container primary document in engine",
      );
    },
  };
}

/** Whether a deletion left out something that had been moved or was still in use. */
function keptSomething(data: Readonly<Record<string, unknown>>): boolean {
  const { keptContainerIds, keptDocumentCount } = data;
  return (
    (typeof keptDocumentCount === "number" && keptDocumentCount > 0) ||
    (Array.isArray(keptContainerIds) && keptContainerIds.length > 0)
  );
}

function createEngineContainerDeleteAndShareOps(
  ctx: EngineContainerOpsContext,
): Pick<
  ContainerContentsStore,
  | "deleteContainer"
  | "emptyTrash"
  | "purgeContainer"
  | "shareWithGroup"
  | "shareWithUser"
> {
  const resolveOrgId = (containerId: string): string | null =>
    ctx.getNodes().find((item) => item.id === containerId)?.organizationId ??
    ctx.getRuntime().auth.organizationId ??
    null;

  const runDeleteOrPurge = async (
    command: Parameters<typeof runEngineContainerDeletePurge>[1],
    operation: Parameters<typeof runEngineContainerDeletePurge>[2],
    errorMessage: string,
  ): Promise<boolean> => {
    try {
      const outcome = await runEngineContainerDeletePurge(
        ctx.client,
        command,
        operation,
      );
      await ctx.refreshLocalContainers();
      if (outcome.mode === "local") {
        if ("deleted" in outcome.result) return outcome.result.deleted;
        if (operation === "purgeContainer") {
          return outcome.result.deletedContainerIds.includes(
            outcome.result.rootContainerId,
          );
        }
        return true;
      }
      return !keptSomething(outcome.data);
    } catch (error) {
      ctx.logError(errorMessage, error);
      return false;
    }
  };

  return {
    deleteContainer: (containerId) =>
      runDeleteOrPurge(
        { containerId, method: "deleteContainer" },
        "deleteContainer",
        "Failed to delete container in engine",
      ),
    emptyTrash: (trashContainerId) =>
      runDeleteOrPurge(
        { method: "emptyTrash", trashContainerId },
        "emptyTrash",
        "Failed to empty trash in engine",
      ),
    purgeContainer: (containerId) =>
      runDeleteOrPurge(
        { containerId, method: "purgeContainer" },
        "purgeContainer",
        "Failed to purge container in engine",
      ),

    async shareWithUser(containerId, userId, accessLevel) {
      try {
        const organizationId = resolveOrgId(containerId);
        if (!organizationId) return false;
        return await runEngineShareContainerWithUser({
          accessLevel,
          apiBaseUrl: ctx.getApiBaseUrl(),
          client: ctx.client,
          containerId,
          organizationId,
          runtime: ctx.getRuntime(),
          userId,
        });
      } catch (error) {
        if (error instanceof UnverifiedUserIdentityError) throw error;
        ctx.logError("Failed to share container with user in engine", error);
        return false;
      }
    },

    async shareWithGroup(containerId, groupId, accessLevel, options) {
      try {
        const organizationId = resolveOrgId(containerId);
        if (!organizationId) return false;
        return await runEngineShareContainerWithGroup({
          accessLevel,
          apiBaseUrl: ctx.getApiBaseUrl(),
          client: ctx.client,
          containerId,
          expectedGroupName: options.expectedGroupName,
          groupId,
          organizationId,
          runtime: ctx.getRuntime(),
        });
      } catch (error) {
        ctx.logError("Failed to share container with group in engine", error);
        return false;
      }
    },
  };
}

export function createEngineContainerStoreOperations(
  ctx: EngineContainerOpsContext,
): Omit<
  ContainerContentsStore,
  | "getCachedContainerWriterProjection"
  | "getSnapshot"
  | "prepareGroupRewrap"
  | "refreshLocalContainers"
  | "subscribe"
  | "updateRuntime"
> {
  const refresh: ContainerContentsStore["refresh"] = async (options) => {
    try {
      const confirmed = await runEngineRefreshRootLane(ctx.client, {
        confirmRootChildListing: true,
      }).catch(() => false);
      if (!confirmed) {
        await ctx.client.dispatch({ method: "syncNow" }).catch(() => undefined);
      }
      await ctx.refreshLocalContainers();
      if (!confirmed) options?.onListingUnavailable?.();
      return confirmed;
    } catch (error) {
      ctx.logError("Failed to refresh engine container tree", error);
      options?.onListingUnavailable?.();
      return false;
    }
  };

  return {
    ...createEngineContainerMetadataOps(ctx),
    ...createEngineContainerDeleteAndShareOps(ctx),
    crawlTreeForCatchUp: (options) => refresh(options),
    createChild: (parentId, name, options) =>
      createEngineChild(ctx, parentId, name, options),
    ensureSystemContainer: (systemSlot, name, options) =>
      ensureEngineSystemContainer(ctx, systemSlot, name, options),
    refresh,
    async refreshRootLane(options) {
      const orgId =
        options?.includeActiveRootChildLane || options?.confirmRootChildListing
          ? ctx.getRuntime().auth.organizationId
          : null;
      const confirmed = await runEngineRefreshRootLane(ctx.client, {
        ...(options?.confirmRootChildListing !== undefined
          ? { confirmRootChildListing: options.confirmRootChildListing }
          : {}),
        ...(options?.includeActiveRootChildLane !== undefined
          ? { includeActiveRootChildLane: options.includeActiveRootChildLane }
          : {}),
        ...(orgId ? { organizationId: orgId } : {}),
      });
      await ctx.refreshLocalContainers();
      if (!confirmed) options?.onListingUnavailable?.();
      return confirmed;
    },
    requestSync() {
      void ctx.client.dispatch({ method: "syncNow" }).catch(() => undefined);
    },
    reslotLocalSystemContainer: (containerId, systemSlot) =>
      reslotEngineLocalSystemContainer(ctx, containerId, systemSlot),
  };
}
