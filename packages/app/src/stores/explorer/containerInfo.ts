import {
  type ContainerInfo,
  type ContainerNode,
  type EngineClient,
  loadContainerInfo,
  type OrganizationGroupSummary,
  type Tearleads,
} from "@tearleads/client-sdk";
import { ContainerWriterProjectionResponseSchema } from "@tearleads/validators/response";
import { useCallback, useMemo } from "react";
import { runEngineSyncQueryContainerProjections } from "../../providers/engine/engineContainerRemoteWorkflow";
import { hydrateEngineCustomGroupNames } from "../../providers/engine/engineGroupNameHydration";
import { syncEngineOrgReadModelOnce } from "../../providers/engine/engineOrgQueries";
import { projectEngineDirectoryAndGroups } from "../../providers/engine/engineOrgReadModelAdapter";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../providers/sdk/TearleadsProvider";

type ParsedContainerProjection = ReturnType<
  typeof ContainerWriterProjectionResponseSchema.parse
>;

async function loadOrganizationGroupsForEngineContainer(input: {
  readonly apiBaseUrl: string | undefined;
  readonly engineClient: EngineClient;
  readonly isAuthenticated: boolean;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly tearleads: Tearleads;
  readonly userId: string | null;
}): Promise<ReadonlyArray<OrganizationGroupSummary>> {
  const {
    apiBaseUrl,
    engineClient,
    isAuthenticated,
    online,
    organizationId,
    tearleads,
    userId,
  } = input;
  if (!isAuthenticated || !organizationId || !userId) {
    return [];
  }
  let readModelRes = await engineClient.dispatch({
    method: "getOrgReadModel",
    organizationId,
    requesterUserId: userId,
  });
  if (
    readModelRes.kind === "orgReadModel" &&
    !readModelRes.readModel.state &&
    online
  ) {
    await syncEngineOrgReadModelOnce(engineClient, organizationId, userId, {
      onlyIfMissing: true,
    }).catch(() => null);
    readModelRes = await engineClient.dispatch({
      method: "getOrgReadModel",
      organizationId,
      requesterUserId: userId,
    });
  }
  if (readModelRes.kind !== "orgReadModel") return [];
  const projected = projectEngineDirectoryAndGroups(
    readModelRes.readModel,
    userId,
  );
  if (!projected) return [];
  const hydrated = await hydrateEngineCustomGroupNames({
    ...(apiBaseUrl ? { apiBaseUrl } : {}),
    client: engineClient,
    directory: projected,
    tearleads,
  });
  return hydrated.groups;
}

async function queryContainerProjectionForInfo(
  engineClient: EngineClient,
  containerId: string,
): Promise<ParsedContainerProjection | undefined> {
  const queried = await runEngineSyncQueryContainerProjections(
    engineClient,
    [containerId],
    false,
  ).catch(() => null);
  const match = queried?.find(
    (item) => item.containerId === containerId && item.kind === "projection",
  );
  if (match?.kind !== "projection") {
    return undefined;
  }
  const parsed = ContainerWriterProjectionResponseSchema.safeParse(
    match.projection,
  );
  return parsed.success ? parsed.data : undefined;
}

async function loadEngineContainerInfo(input: {
  readonly apiBaseUrl: string | undefined;
  readonly containerContents: Tearleads["containerContents"];
  readonly containerId: string;
  readonly engineClient: EngineClient;
  readonly fallbackParentId: string | null;
  readonly isAuthenticated: boolean;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly remoteInfoMode: "if-synced" | "never";
  readonly tearleads: Tearleads;
  readonly userId: string | null;
}): Promise<ContainerInfo> {
  const { containerContents, containerId, engineClient, remoteInfoMode } =
    input;
  const containerRes = await engineClient.dispatch({
    containerId,
    method: "getContainer",
  });
  const container =
    containerRes.kind === "container" ? containerRes.container : null;
  const localContainerInfo = {
    hasSyncedContainer:
      typeof container?.metadataDocumentId === "string" &&
      container.metadataDocumentId.length > 0,
    localCreatedAt: container?.localCreatedAt ?? null,
    localUpdatedAt: container?.localUpdatedAt ?? null,
    organizationId: container?.organizationId ?? null,
    parentId: container?.parentId ?? input.fallbackParentId,
  };
  const loadOrganizationGroups = () =>
    loadOrganizationGroupsForEngineContainer(input);
  const shouldLoadRemote =
    remoteInfoMode === "if-synced" && localContainerInfo.hasSyncedContainer;
  const containerProjection = shouldLoadRemote
    ? await queryContainerProjectionForInfo(engineClient, containerId)
    : undefined;
  if (containerProjection) {
    return loadContainerInfo({
      apiClient: {
        getContainerWriterProjection: async () => containerProjection,
      },
      containerId,
      containerProjection,
      loadOrganizationGroups,
      localContainerInfo,
      parentId: localContainerInfo.parentId,
      remoteInfoMode: "always",
    });
  }
  return containerContents.loadContainerInfo({
    containerId,
    loadOrganizationGroups,
    localContainerInfo,
    parentId: localContainerInfo.parentId,
    remoteInfoMode: shouldLoadRemote ? "always" : remoteInfoMode,
  });
}

export function useExplorerContainerInfoLoader(input: {
  readonly appData: Pick<RuntimeSnapshot, "auth" | "state">;
  readonly nodes: ReadonlyArray<ContainerNode>;
}): (containerId: string) => Promise<ContainerInfo> {
  const { appData, nodes } = input;
  const tearleads = useTearleads();
  const { containerContents } = tearleads;
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const nodesById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );

  const { isAuthenticated, organizationId, userId } = appData.auth;
  const { online } = appData.state;

  return useCallback(
    async (containerId: string) => {
      const node = nodesById.get(containerId);
      const remoteInfoMode = isAuthenticated && online ? "if-synced" : "never";
      if (!engineClient) {
        return containerContents.loadContainerInfo({
          containerId,
          parentId: node?.parentId ?? null,
          remoteInfoMode,
        });
      }
      return loadEngineContainerInfo({
        apiBaseUrl,
        containerContents,
        containerId,
        engineClient,
        fallbackParentId: node?.parentId ?? null,
        isAuthenticated,
        online,
        organizationId,
        remoteInfoMode,
        tearleads,
        userId,
      });
    },
    [
      apiBaseUrl,
      containerContents,
      engineClient,
      isAuthenticated,
      nodesById,
      online,
      organizationId,
      tearleads,
      userId,
    ],
  );
}
