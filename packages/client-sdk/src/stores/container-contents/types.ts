import type {
  ContainerAccessLevel,
  ReferencedPrincipalHead,
} from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import type { PurgeOptions } from "../../workflows/container-contents/container-state/purge/purgeProgress";
import type { ContainerContentsPersistence } from "../../workflows/container-contents/containerPersistence";
import type { ContainerDocumentObjectSyncState } from "../../workflows/container-contents/syncState";
import type { ContainerContentsStoreRuntime as ShellContainerContentsStoreRuntime } from "../../workflows/shared/shellRuntimeTypes";
import type {
  ContainerContentsStoreSyncState,
  RefreshRootLaneOptions,
} from "./syncAgent/syncAgentTypes";

// Reuse the canonical access-level union from the crypto layer (the same source
// `ContainerShareAccessLevel` chains to) rather than re-spelling the literals,
// so the two can't drift.
export type ContainerContentsShareAccessLevel = ContainerAccessLevel;

export interface ContainerContentsStoreOptions {
  logLabel?: string | undefined;
  persistence?: ContainerContentsPersistence | undefined;
}

/** Lets an explicit tree refresh learn that it may have stopped short. */
export interface ContainerTreeRefreshObserver {
  /**
   * Called once the refresh settles if any container listing request failed
   * or timed out while it ran, so lanes may have stayed unlisted. A refused
   * or unverifiable item is not reported: retrying cannot fix it.
   */
  readonly onListingUnavailable?: (() => void) | undefined;
}

export interface ContainerNode {
  systemSlot?: ContainerSystemSlot | null;
  createdAt?: string | null;
  effectiveAccessLevel?: ContainerAccessLevel | undefined;
  id: string;
  icon?: string | null;
  metadataDocumentId?: string | null;
  /** False while a discovered remote folder has no local metadata content. */
  metadataReady?: boolean;
  /** Canonical document id stored in encrypted metadata; never a device-local id. */
  primaryDocumentId?: string | null;
  organizationId: string;
  name: string;
  parentId: string | null;
  /** True for top-level roots and directly granted nested folders listed on the root lane. */
  rootLaneMember?: boolean | undefined;
  syncState: ContainerDocumentObjectSyncState;
  kind: "container";
  updatedAt?: string | null;
}

// The store surface exposed through context: the snapshot fields plus the
// store's mutation/refresh methods, spelled as a Pick so the two can't drift.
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
  /** A background folder listing is pending, independently of local readiness. */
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

/**
 * Shared per-scope container tree and mutation store.
 *
 * Ordinary metadata/topology writes (`createChild`, `moveContainer`,
 * `renameContainer`, and `setContainerIcon`) commit to local persistence and
 * update subscribers before their queued remote sync converges. Destructive
 * and access-control operations retain their explicit remote-authority gates.
 */
/** How `createChild` names the new container. */
export interface CreateChildContainerOptions {
  /**
   * A stable UUID v4-shaped id, so a caller that makes the same container
   * again, such as a seed on its rerun, can find it by id. Random otherwise.
   */
  readonly id?: string | undefined;
}

export interface ContainerContentsStore {
  /** Reverts a queued container move back to its previous parent locally. */
  cancelContainerMove: (containerId: string) => Promise<boolean>;
  /**
   * Makes a child folder. `options.id` gives it a stable UUID v4-shaped id,
   * so a caller can find it again by id; null when that id is malformed or
   * already in the tree.
   */
  createChild: (
    parentId: string,
    name: string,
    options?: CreateChildContainerOptions | undefined,
  ) => Promise<ContainerNode | null>;
  deleteContainer: (containerId: string) => Promise<boolean>;
  /**
   * Discards a blocked or refused local-only folder create when it has no child
   * containers and no placed documents.
   */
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
  /**
   * Moves a system container this device has never uploaded onto another
   * system slot. It keeps its id, its parent and its documents, unless the
   * account's container already holds that slot: the copy then folds into it
   * and the account's node is returned. Null when the container is not a
   * system child, may already be known to the server (it has a remote
   * identity or a queued create), has a local sibling on that slot, or cannot
   * fold into the account's container yet.
   */
  reslotLocalSystemContainer: (
    containerId: string,
    systemSlot: ContainerSystemSlot,
  ) => Promise<ContainerNode | null>;
  purgeContainer: (
    containerId: string,
    options?: PurgeOptions,
  ) => Promise<boolean>;
  emptyTrash: (
    trashContainerId: string,
    options?: PurgeOptions,
  ) => Promise<boolean>;
  // `options.requireExistingGrant` gates the preparation check only. The
  // prepared `rewrap` is always grant-preserving: it re-wraps a signed grant
  // and never mints one, so it carries no chosen group name, and it throws
  // (rather than healing through a policy mutation) when the container
  // manifest grants the group but the verified policy has no matching grant.
  prepareGroupRewrap: (
    containerId: string,
    groupId: string,
    accessLevel: ContainerContentsShareAccessLevel,
    options?: { requireExistingGrant?: boolean } | undefined,
  ) => Promise<ContainerGroupRewrapPreparation | null>;
  /**
   * Watermarked tree crawl for unacknowledged catch-up. Returns `true` when
   * every queued parent lane listed and applied cleanly, so containers whose
   * row was not served did not move; `false` when it stopped short, refused a
   * row, or could not run.
   */
  crawlTreeForCatchUp: (
    options?: ContainerTreeRefreshObserver,
  ) => Promise<boolean>;
  refresh: (options?: ContainerTreeRefreshObserver) => Promise<boolean>;
  refreshRootLane: (
    options?: RefreshRootLaneOptions & ContainerTreeRefreshObserver,
  ) => Promise<boolean>;
  // Re-read root-lane containers from local SQLite into the snapshot with NO
  // server round-trip. Surfaces a just-persisted container — e.g. the Trash bin
  // that registration/org-creation provisioned server-side and wrote to SQLite
  // via persistRegistrationBootstrap — instantly, instead of waiting for the
  // remote root-lane pull. Idempotent with a later remote pull: the merge is
  // keyed by container id, so the pull reconciles in place rather than duplicating.
  refreshLocalContainers: () => Promise<void>;
  requestSync: () => void;
  renameContainer: (
    containerId: string,
    name: string,
  ) => Promise<ContainerNode | null>;
  /** Null clears the preference. Target must be hydrated, linked and synced once. */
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
      /**
       * The display name the group was chosen by. Required: the share fails
       * closed if the verified group policy commits a different name. Signed
       * names are unique within an organization by construction (enforced at
       * group creation), so the target's own name identifies it.
       */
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
  updateRuntime(runtime: ShellContainerContentsStoreRuntime): void;
}

export interface EnsureSystemContainerOptions {
  // The icon the folder should hold. A remote folder whose metadata has not
  // been downloaded (`ContainerNode.metadataReady` is false) keeps what it
  // has: its icon is not known until then.
  icon?: string | null | undefined;
  skipAdvancedManagedRoot?: boolean | undefined;
  // For local-first bootstrap paths where slow remote I/O must not block the
  // caller from creating the deterministic local system container.
  deferRemoteBootstrap?: boolean | undefined;
  // Create the deterministic local system container without queuing the remote
  // create. A later ensureSystemContainer call without this flag promotes the
  // local slot into the sync queue.
  deferRemoteSync?: boolean | undefined;
}

export interface ContainerContentsStoreState
  extends ContainerContentsStoreSyncState {
  listeners: Set<() => void>;
  snapshot: ContainerContentsSnapshot;
  writeChain: Promise<ContainerNode | null>;
}
