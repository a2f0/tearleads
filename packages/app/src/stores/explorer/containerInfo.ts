import type {
  ContainerInfo,
  ContainerNode,
  EngineClient,
  OrganizationGroupSummary,
  Tearleads,
} from "@tearleads/client-sdk";

type ContainerInfoRemote = NonNullable<ContainerInfo["remoteInfo"]>;
type ContainerInfoGrant = ContainerInfoRemote["grants"][number];
type ContainerInfoGrantRow = ContainerInfoRemote["grantRows"][number];
type ContainerInfoSecurityDetails = NonNullable<
  ContainerInfoRemote["security"]
>;
type ContainerInfoPathEntry = ContainerInfoSecurityDetails["path"][number];
type ContainerInfoSyncCursor = ContainerInfoRemote["syncCursors"][number];

import {
  hydrateEngineCustomGroupNames,
  projectEngineDirectoryAndGroups,
  runEngineSyncQueryContainerProjections,
  syncEngineOrgReadModelOnce,
} from "@tearleads/client-sdk/engine-workflows";
import type {
  ContainerAccessLevel,
  ContainerGrantSubjectType,
} from "@tearleads/crypto";
import { ContainerWriterProjectionResponseSchema } from "@tearleads/validators/response";
import { useCallback, useMemo } from "react";
import { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import {
  type RuntimeSnapshot,
  useTearleads,
} from "../../providers/sdk/TearleadsProvider";

/**
 * Loads what Get Info shows about a container. Group names can take much longer
 * than the rest, so `onGroupsLoading` receives them on their own and the result
 * does not wait for them. A caller that already has the organization's group
 * names passes `null`, and none are loaded.
 */
export type LoadContainerInfo = (
  containerId: string,
  onGroupsLoading:
    | ((groups: Promise<ReadonlyArray<OrganizationGroupSummary>>) => void)
    | null,
) => Promise<ContainerInfo>;

type ParsedContainerProjection = ReturnType<
  typeof ContainerWriterProjectionResponseSchema.parse
>;

interface ParsedContainerManifestState {
  readonly containerId: string;
  readonly directGrants: ReadonlyArray<ContainerInfoGrant>;
  readonly eventHash: string;
  readonly parentContainerId: string | null;
  readonly parentManifestHash: string | null;
  readonly referencedPrincipalCount: number;
}

function isContainerAccessLevel(value: unknown): value is ContainerAccessLevel {
  return value === "admin" || value === "read" || value === "write";
}

function isContainerGrantSubjectType(
  value: unknown,
): value is ContainerGrantSubjectType {
  return value === "group" || value === "user";
}

function readRequiredString(
  record: Record<string, unknown>,
  key: string,
): string {
  const value = Reflect.get(record, key);
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(
      `Container manifest state.${key} must be a non-empty string`,
    );
  }
  return value;
}

function readNullableString(
  record: Record<string, unknown>,
  key: string,
): string | null {
  const value = Reflect.get(record, key);
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new Error(`Container manifest state.${key} must be a string or null`);
  }
  return value;
}

function parseContainerManifestState(
  state: Record<string, unknown>,
): ParsedContainerManifestState {
  const rawGrants = Reflect.get(state, "directGrants");
  if (!Array.isArray(rawGrants)) {
    throw new Error("Container manifest state.directGrants must be an array");
  }
  const directGrants: ContainerInfoGrant[] = rawGrants.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Container manifest directGrant must be an object");
    }
    const accessLevel = Reflect.get(entry, "accessLevel");
    const subjectType = Reflect.get(entry, "subjectType");
    const subjectId = Reflect.get(entry, "subjectId");
    if (
      !isContainerAccessLevel(accessLevel) ||
      !isContainerGrantSubjectType(subjectType) ||
      typeof subjectId !== "string" ||
      subjectId.length === 0
    ) {
      throw new Error("Container manifest directGrant is invalid");
    }
    return { accessLevel, subjectId, subjectType };
  });
  const rawHeads = Reflect.get(state, "referencedPrincipalHeads");
  return {
    containerId: readRequiredString(state, "containerId"),
    directGrants,
    eventHash: readRequiredString(state, "eventHash"),
    parentContainerId: readNullableString(state, "parentContainerId"),
    parentManifestHash: readNullableString(state, "parentManifestHash"),
    referencedPrincipalCount: Array.isArray(rawHeads) ? rawHeads.length : 0,
  };
}

function sortGrants<T extends ContainerInfoGrant>(grants: readonly T[]): T[] {
  return [...grants].sort((left, right) =>
    `${left.subjectType}:${left.subjectId}`.localeCompare(
      `${right.subjectType}:${right.subjectId}`,
    ),
  );
}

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

function formatContainerInfoFromProjection(input: {
  readonly containerId: string;
  readonly local: {
    readonly createdAt: string | null;
    readonly updatedAt: string | null;
  };
  readonly parentId: string | null;
  readonly projection: ParsedContainerProjection;
}): ContainerInfo {
  const { containerId, local, parentId, projection } = input;
  if (projection.path.length !== projection.containerKeks.length) {
    throw new Error("Container projection path and KEKs are inconsistent");
  }
  const states = projection.path.map((bundle) =>
    parseContainerManifestState(bundle.state),
  );
  const pathEntries: ContainerInfoPathEntry[] = projection.path.map(
    (bundle, index) => {
      const state = states[index];
      const kek = projection.containerKeks[index];
      if (!state || !kek) {
        throw new Error("Container projection path and KEKs are inconsistent");
      }
      return {
        containerId: state.containerId,
        containerKeyEpoch: kek.containerKeyEpoch,
        containerKeyEpochId: kek.containerKeyEpochId,
        directGrantCount: state.directGrants.length,
        eventHash: state.eventHash,
        keyEpochHash: kek.keyEpochHash,
        keyTargetHash: kek.keyTargetHash,
        manifestHash: bundle.manifestHash,
        manifestHistoryCount: kek.containerManifestHistory.length,
        parentContainerId: state.parentContainerId,
        parentManifestHash: state.parentManifestHash,
        recipientTargetCount: kek.recipientTargets.length,
        referencedPrincipalCount: state.referencedPrincipalCount,
        wrapCount: kek.wraps.length,
      };
    },
  );
  const targetBundle = projection.path.at(-1);
  const targetState = states.at(-1);
  const targetPathEntry = pathEntries.at(-1);
  const targetKek = projection.containerKeks.at(-1);
  if (!targetBundle || !targetState || !targetPathEntry || !targetKek) {
    throw new Error("Container projection is empty");
  }
  if (targetState.containerId !== projection.containerId) {
    throw new Error("Container projection target is inconsistent");
  }
  if (targetKek.containerId !== projection.containerId) {
    throw new Error("Container target KEK is inconsistent");
  }
  if (targetKek.accessManifestHash !== targetBundle.manifestHash) {
    throw new Error("Container target KEK is stale");
  }
  const grantRows: ContainerInfoGrantRow[] = sortGrants(
    states.flatMap((state) =>
      state.directGrants.map((grant) => ({
        accessLevel: grant.accessLevel,
        inherited: state.containerId !== projection.containerId,
        sourceContainerId: state.containerId,
        subjectId: grant.subjectId,
        subjectType: grant.subjectType,
      })),
    ),
  );
  const security: ContainerInfoSecurityDetails = {
    currentContainerKeyEpoch: targetPathEntry.containerKeyEpoch,
    currentContainerKeyEpochId: targetPathEntry.containerKeyEpochId,
    currentManifestHash: targetPathEntry.manifestHash,
    currentManifestHistoryCount: targetPathEntry.manifestHistoryCount,
    currentParentContainerKeyEpochId: targetKek.parentContainerKeyEpochId,
    currentReferencedPrincipalCount: targetPathEntry.referencedPrincipalCount,
    path: pathEntries,
    pathLength: pathEntries.length,
  };
  return {
    local,
    remoteInfo: {
      grantRows,
      grants: sortGrants(targetState.directGrants),
      groups: [],
      security,
      syncCursors: buildContainerInfoSyncCursors(containerId, parentId),
    },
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
  const containerRes = await engineClient.dispatch({
    containerId,
    method: "getContainer",
  });
  const container =
    containerRes.kind === "container" ? containerRes.container : null;
  const hasSyncedContainer =
    typeof container?.metadataDocumentId === "string" &&
    container.metadataDocumentId.length > 0;
  const parentId = container?.parentId ?? input.fallbackParentId;
  const local = {
    createdAt: container?.localCreatedAt ?? null,
    updatedAt: container?.localUpdatedAt ?? null,
  };
  if (remoteInfoMode !== "if-synced" || !hasSyncedContainer) {
    return { local, remoteInfo: null };
  }
  // Nothing is loaded for a caller that takes no names.
  input.onGroupsLoading?.(loadOrganizationGroupsForEngineContainer(input));
  const projection = await queryContainerProjectionForInfo(
    engineClient,
    containerId,
  );
  if (!projection) {
    throw new Error("Container info could not be loaded.");
  }
  return formatContainerInfoFromProjection({
    containerId,
    local,
    parentId,
    projection,
  });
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
