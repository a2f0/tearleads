import type {
  ContainerAccessLevel,
  ReferencedPrincipalHead,
} from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import type { ContainerDocumentObjectSyncState } from "../../workflows/container-contents/syncState";
import type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";

export type { ContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";

export type ContainerContentsShareAccessLevel = ContainerAccessLevel;

export interface PurgeProgress {
  readonly completedCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
}

export type PurgeMoveSettlement = "waiting" | "unsettled";

export interface PurgeOptions {
  onMoveSettlement?: ((settlement: PurgeMoveSettlement) => void) | undefined;
  onProgress?: ((progress: PurgeProgress) => void) | undefined;
  /**
   * Nobody waits any longer for a part of the deletion that has begun. What it
   * still deletes is not reported, and nothing follows it.
   */
  onUnanswered?: (() => void) | undefined;
  signal?: AbortSignal | undefined;
}

export interface RefreshRootLaneOptions {
  readonly includeActiveRootChildLane?: boolean | undefined;
  readonly confirmRootChildListing?: boolean | undefined;
  readonly parentIds?: ReadonlyArray<string | null> | undefined;
}

export interface ContainerContentsStoreOptions {
  logLabel?: string | undefined;
}

export interface ContainerTreeRefreshObserver {
  readonly onListingUnavailable?: (() => void) | undefined;
}

export interface ContainerNode {
  systemSlot?: ContainerSystemSlot | null;
  createdAt?: string | null;
  effectiveAccessLevel?: ContainerAccessLevel | undefined;
  id: string;
  icon?: string | null;
  metadataDocumentId?: string | null;
  metadataReady?: boolean;
  primaryDocumentId?: string | null;
  organizationId: string;
  name: string;
  parentId: string | null;
  rootLaneMember?: boolean | undefined;
  syncState: ContainerDocumentObjectSyncState;
  kind: "container";
  updatedAt?: string | null;
}

export type ContainerContentsContextValue = ContainerContentsSnapshot &
  Pick<
    ContainerContentsStore,
    | "cancelContainerMove"
    | "createChild"
    | "deleteContainer"
    | "discardBlockedContainerCreate"
    | "emptyTrash"
    | "ensureSystemContainer"
    | "moveContainer"
    | "purgeContainer"
    | "refresh"
    | "refreshRootLane"
    | "renameContainer"
    | "requestSync"
    | "setContainerIcon"
    | "setContainerPrimaryDocument"
    | "shareWithGroup"
    | "shareWithUser"
  >;

export interface ContainerContentsSnapshot {
  readonly hydrating?: true;
  nodes: ReadonlyArray<ContainerNode>;
  ready: boolean;
}

export type ContainerGroupRewrapPreparation =
  | {
      status: "not-granted";
    }
  | {
      isCurrent(
        expectedGroupHead: ReferencedPrincipalHead,
        expectedContainerId: string,
        expectedOrganizationId: string,
      ): Promise<boolean>;
      rewrap(): Promise<boolean>;
      status: "prepared";
    };

export interface CreateChildContainerOptions {
  readonly id?: string | undefined;
}

export interface EnsureSystemContainerOptions {
  icon?: string | null | undefined;
  /**
   * A folder that this device made for the same purpose, on whichever slot. It takes the slot if
   * no folder has it. If the account's folder has it, the copy folds into that one.
   */
  localCopyId?: string | undefined;
  skipAdvancedManagedRoot?: boolean | undefined;
  deferRemoteBootstrap?: boolean | undefined;
  deferRemoteSync?: boolean | undefined;
}

export interface ContainerContentsStore {
  cancelContainerMove: (containerId: string) => Promise<boolean>;
  createChild: (
    parentId: string,
    name: string,
    options?: CreateChildContainerOptions | undefined,
  ) => Promise<ContainerNode | null>;
  deleteContainer: (containerId: string) => Promise<boolean>;
  discardBlockedContainerCreate: (containerId: string) => Promise<boolean>;
  ensureSystemContainer: (
    systemSlot: ContainerSystemSlot,
    name: string,
    options?: EnsureSystemContainerOptions | undefined,
  ) => Promise<ContainerNode | null>;
  moveContainer: (
    containerId: string,
    parentId: string,
  ) => Promise<ContainerNode | null>;
  purgeContainer: (
    containerId: string,
    options?: PurgeOptions,
  ) => Promise<boolean>;
  emptyTrash: (
    trashContainerId: string,
    options?: PurgeOptions,
  ) => Promise<boolean>;
  prepareGroupRewrap: (
    containerId: string,
    groupId: string,
    accessLevel: ContainerContentsShareAccessLevel,
    options?: { requireExistingGrant?: boolean } | undefined,
  ) => Promise<ContainerGroupRewrapPreparation | null>;
  crawlTreeForCatchUp: (
    options?: ContainerTreeRefreshObserver,
  ) => Promise<boolean>;
  refresh: (options?: ContainerTreeRefreshObserver) => Promise<boolean>;
  refreshRootLane: (
    options?: RefreshRootLaneOptions & ContainerTreeRefreshObserver,
  ) => Promise<boolean>;
  refreshLocalContainers: () => Promise<void>;
  requestSync: () => void;
  renameContainer: (
    containerId: string,
    name: string,
  ) => Promise<ContainerNode | null>;
  setContainerPrimaryDocument: (
    containerId: string,
    documentId: string | null,
  ) => Promise<ContainerNode | null>;
  setContainerIcon: (
    containerId: string,
    icon: string | null,
  ) => Promise<ContainerNode | null>;
  shareWithGroup: (
    containerId: string,
    groupId: string,
    accessLevel: ContainerContentsShareAccessLevel,
    options: {
      expectedGroupName: string;
    },
  ) => Promise<boolean>;
  shareWithUser: (
    containerId: string,
    userId: string,
    accessLevel: ContainerContentsShareAccessLevel,
  ) => Promise<boolean>;
  getCachedContainerWriterProjection: (
    containerId: string,
  ) => ContainerWriterProjectionResponse | null;
  getSnapshot: () => ContainerContentsSnapshot;
  subscribe: (listener: () => void) => () => void;
  updateRuntime: (runtime: ContainerContentsStoreRuntime) => void;
}
