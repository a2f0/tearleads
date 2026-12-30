import type {
  ContainerInfo,
  ContainerNode,
  EngineClient,
  OrganizationGroupSummary,
  Tearleads,
} from "@tearleads/client-sdk";

type ContainerInfoRemote = NonNullable<ContainerInfo["remoteInfo"]>;
type ContainerInfoSyncCursor = ContainerInfoRemote["syncCursors"][number];

import {
  type EngineFolderAccess,
  runEngineReadFolderAccess,
  showEngineDirectoryAndGroups,
  syncEngineOrgReadModelOnce,
} from "@tearleads/client-sdk/engine-workflows";
import { useCallback, useMemo } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../providers/sdk/TearleadsProvider";

/**
 * Loads what Get Info shows about a container. The organization's groups can take
 * much longer than the rest, so `onGroupsLoading` receives them on their own and
 * the result does not wait for them. A caller that already has them passes
 * `null`, and none are loaded.
 */
export type LoadContainerInfo = (
  containerId: string,
  onGroupsLoading:
    | ((groups: Promise<ReadonlyArray<OrganizationGroupSummary>>) => void)
    | null,
) => Promise<ContainerInfo>;

function buildContainerInfoSyncCursors(
  containerId: string,
  parentId: string | null,
): ContainerInfoSyncCursor[] {
  return [
    {
      label: "Parent Listing",
      laneId: parentId ? `parent:${parentId}` : "root",
      laneKind: "container_parent",
      savedAt: null,
      watermarkId: null,
      watermarkUpdatedAt: null,
    },
    {
      label: "Child Containers",
      laneId: `parent:${containerId}`,
      laneKind: "container_parent",
      savedAt: null,
      watermarkId: null,
      watermarkUpdatedAt: null,
    },
    {
      label: "Documents",
      laneId: containerId,
      laneKind: "container_documents",
      savedAt: null,
      watermarkId: null,
      watermarkUpdatedAt: null,
    },
  ];
}

type FolderAccess = Extract<EngineFolderAccess, { readonly status: "read" }>;

/** Lays out what the engine has checked as the panel shows it. */
function showFolderAccess(
  access: FolderAccess,
  parentId: string | null,
): ContainerInfoRemote {
  const { grants, levels } = access;
  const folder = levels.at(-1);
  if (!folder) throw new Error("The folder's own state is missing.");
  return {
    grantRows: grants,
    grants: grants
      .filter((grant) => !grant.inherited)
      .map(({ accessLevel, subjectId, subjectType }) => ({
        accessLevel,
        subjectId,
        subjectType,
      })),
    groups: [],
    security: {
      currentContainerKeyEpoch: folder.containerKeyEpoch,
      currentContainerKeyEpochId: folder.containerKeyEpochId,
      currentManifestHash: folder.manifestHash,
      currentManifestHistoryCount: folder.manifestHistoryCount,
      currentParentContainerKeyEpochId: folder.parentContainerKeyEpochId,
      currentReferencedPrincipalCount: folder.referencedPrincipalCount,
      path: levels,
      pathLength: levels.length,
    },
    syncCursors: buildContainerInfoSyncCursors(folder.containerId, parentId),
  };
}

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
  const shown = showEngineDirectoryAndGroups({
    apiBaseUrl,
    client: engineClient,
    readModel: readModelRes.readModel,
    tearleads,
    userId,
  });
  return shown?.groups ?? [];
}

async function readFolderAccessForInfo(
  engineClient: EngineClient,
  containerId: string,
): Promise<FolderAccess> {
  const access = await runEngineReadFolderAccess(
    engineClient,
    containerId,
  ).catch(() => null);
  if (!access) throw new Error("Container info could not be loaded.");
  if (access.status === "unavailable") {
    throw new Error(
      "This folder no longer exists, or you no longer have access to it.",
    );
  }
  return access;
}

async function loadEngineContainerInfo(input: {
  readonly apiBaseUrl: string | undefined;
  readonly containerId: string;
  readonly engineClient: EngineClient;
  readonly fallbackParentId: string | null;
  readonly isAuthenticated: boolean;
  readonly onGroupsLoading: Parameters<LoadContainerInfo>[1];
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly remoteInfoMode: "if-synced" | "never";
  readonly tearleads: Tearleads;
  readonly userId: string | null;
}): Promise<ContainerInfo> {
  const { containerId, engineClient, remoteInfoMode } = input;
  let attributionUnavailable = false;
  const [containerRes, attributionRes] = await Promise.all([
    engineClient.dispatch({
      containerId,
      method: "getContainer",
    }),
    engineClient
      .dispatch({
        method: "listContainerAttribution",
        params: { containerId },
      })
      .catch(() => {
        attributionUnavailable = true;
        return null;
      }),
  ]);
  const container =
    containerRes.kind === "container" ? containerRes.container : null;
  if (attributionRes && attributionRes.kind !== "containerAttribution") {
    attributionUnavailable = true;
  }
  const attribution =
    attributionRes?.kind === "containerAttribution"
      ? {
          accessEvents: attributionRes.result.accessEvents,
          metadataContributors: attributionRes.result.metadataContributors,
          metadataSpans: attributionRes.result.metadataSpans,
        }
      : null;
  const hasSyncedContainer =
    typeof container?.metadataDocumentId === "string" &&
    container.metadataDocumentId.length > 0;
  const parentId = container?.parentId ?? input.fallbackParentId;
  const local = {
    createdAt: container?.localCreatedAt ?? null,
    updatedAt: container?.localUpdatedAt ?? null,
  };
  if (remoteInfoMode !== "if-synced" || !hasSyncedContainer) {
    return {
      attribution,
      ...(attributionUnavailable ? { attributionUnavailable: true } : {}),
      local,
      remoteInfo: null,
    };
  }
  // Nothing is loaded for a caller that takes no names.
  input.onGroupsLoading?.(loadOrganizationGroupsForEngineContainer(input));
  const access = await readFolderAccessForInfo(engineClient, containerId);
  return {
    attribution,
    ...(attributionUnavailable ? { attributionUnavailable: true } : {}),
    local,
    remoteInfo: showFolderAccess(access, parentId),
  };
}

export function useExplorerContainerInfoLoader(input: {
  readonly appData: Pick<RuntimeSnapshot, "auth" | "state">;
  readonly nodes: ReadonlyArray<ContainerNode>;
}): LoadContainerInfo {
  const { appData, nodes } = input;
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const apiBaseUrl = useOptionalAppHostConfig()?.apiBaseUrl;
  const nodesById = useMemo(
    () => new Map(nodes.map((node) => [node.id, node])),
    [nodes],
  );

  const { isAuthenticated, organizationId, userId } = appData.auth;
  const { online } = appData.state;

  return useCallback<LoadContainerInfo>(
    async (containerId, onGroupsLoading) => {
      if (!engineClient) {
        return {
          local: { createdAt: null, updatedAt: null },
          remoteInfo: null,
        };
      }
      const node = nodesById.get(containerId);
      const remoteInfoMode = isAuthenticated && online ? "if-synced" : "never";
      return loadEngineContainerInfo({
        apiBaseUrl,
        containerId,
        engineClient,
        fallbackParentId: node?.parentId ?? null,
        isAuthenticated,
        onGroupsLoading,
        online,
        organizationId,
        remoteInfoMode,
        tearleads,
        userId,
      });
    },
    [
      apiBaseUrl,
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
