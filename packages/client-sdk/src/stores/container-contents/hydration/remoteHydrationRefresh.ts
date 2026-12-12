import type { ReconnectCrawl } from "../../../workflows/container-contents/remoteHydration";
import {
  type ContainerStoreScope,
  ownsContainerStore,
} from "../containerState/storeScope";
import type { ContainerContentsStoreSyncAgent } from "../syncAgent/syncAgentTypes";
import type {
  ContainerContentsStore,
  ContainerTreeRefreshObserver,
} from "../types";

export interface RemoteHydrationRefreshOptions {
  followDiscoveredParentLanes?: boolean | undefined;
  reconnect?: ReconnectCrawl | undefined;
  onFullyHydrated?: (() => Promise<void> | void) | undefined;
  parentIds?: ReadonlyArray<string | null> | undefined;
  resetAllLaneWatermarks?: boolean | undefined;
  resetRootLaneWatermark?: boolean | undefined;
  recreateOnFullyHydratedAfterReset?:
    | (() => () => Promise<void> | void)
    | undefined;
  retainOnReset?: boolean | undefined;
  scheduleSyncAfterHydration?: boolean | undefined;
  scheduleSyncOnHydrationChange?: boolean | undefined;
}

export type RemoteHydrationRequester = (
  options: RemoteHydrationRefreshOptions,
) => Promise<void>;

/**
 * The store's explicit tree refreshes. Each reports whether any container
 * listing request failed or timed out while it ran: it waits on every crawl
 * that lists its lanes, so each of their failures falls inside that window.
 * Another crawl failing meanwhile is reported too, which errs toward calling
 * the tree possibly stale.
 */
export function createTreeRefreshMethods(
  state: { readonly containerListingFailures: number },
  syncAgent: Pick<
    ContainerContentsStoreSyncAgent,
    "refresh" | "refreshRootLane"
  >,
): Pick<
  ContainerContentsStore,
  "crawlTreeForCatchUp" | "refresh" | "refreshRootLane"
> {
  const observe = async (
    refresh: () => Promise<boolean>,
    observer: ContainerTreeRefreshObserver | undefined,
  ): Promise<boolean> => {
    const failuresBefore = state.containerListingFailures;
    const started = await refresh();
    if (state.containerListingFailures !== failuresBefore) {
      observer?.onListingUnavailable?.();
    }
    return started;
  };
  return {
    crawlTreeForCatchUp: async (options) => {
      let completed = false;
      let unavailable = false;
      const started = await observe(
        () =>
          syncAgent.refresh({
            onFullyHydrated: () => {
              completed = true;
            },
            resetAllLaneWatermarks: false,
            retainOnReset: false,
            scheduleSyncAfterHydration: false,
          }),
        {
          onListingUnavailable: () => {
            unavailable = true;
            options?.onListingUnavailable?.();
          },
        },
      );
      return started && completed && !unavailable;
    },
    refresh: (options) =>
      observe(
        () => syncAgent.refresh({ resetAllLaneWatermarks: true }),
        options,
      ),
    refreshRootLane: (options) =>
      observe(() => syncAgent.refreshRootLane(options), options),
  };
}

interface RemoteHydrationRefreshState extends ContainerStoreScope {
  containerParentIdsNeedingHydration: Set<string | null>;
  containersById: ReadonlyMap<string, RefreshRootContainerLike>;
  initialized: boolean;
  remoteHydrationPromise: Promise<void> | null;
  runtime: ContainerStoreScope["runtime"] & {
    auth: {
      isAuthenticated: boolean;
      organizationId?: string | null | undefined;
    };
    infra: { dbStatus: string };
    state: { containerId?: string | null | undefined; online: boolean };
  };
}

export interface RefreshRootContainerLike {
  container: {
    id: string;
    metadataDocumentId?: string | null | undefined;
    organizationId: string | null;
    parentId: string | null;
    systemSlot?: string | null | undefined;
  };
}

// Resolve the parent whose child lane the provisioned-system-container poll
// should list to pull organization-born children (Trash) into the tree.
//
// It must NOT trust runtime.state.containerId: after a cold-cache login of an
// already-registered user, that value is still the pre-auth device-first LOCAL
// root (organizationId "", no remote metadata) — login() never adopts the server
// root id, and reconcileLocalOnlyRootContainers later deletes the local root out
// from under it. Listing that dead local root's child lane returns nothing, so
// the poll never pulls Trash, never satisfies its stop condition, and spins its
// whole retry budget churning the tree (the sidebar flicker).
//
// Prefer instead the reconciled server root already in the tree: the top-level
// (parentId === null) container in the viewer's own organization that carries
// remote metadata. Fall back to runtime.state.containerId when no such root is
// loaded yet — the null discovery lane then surfaces it and hydrateRemoteContainers
// crawls a freshly-discovered container's child lane within the same pass.
function resolveActiveRootChildLaneParentId(
  state: RemoteHydrationRefreshState,
): string | null | undefined {
  return resolveReconciledRootId(state) ?? state.runtime.state.containerId;
}

/** The viewer's own server root, once the tree holds it. */
function resolveReconciledRootId(
  state: RemoteHydrationRefreshState,
): string | null {
  const organizationId = state.runtime.auth.organizationId ?? null;
  if (organizationId !== null) {
    for (const { container } of state.containersById.values()) {
      if (
        container.parentId === null &&
        !container.systemSlot &&
        container.organizationId === organizationId &&
        (container.metadataDocumentId ?? null) !== null
      ) {
        return container.id;
      }
    }
  }

  return null;
}

// One pass can return before the lane is listed: it joined a crawl already
// in flight, which queues the lane for the next one, or the crawl it started
// only reconciled the root. A third covers both in a row.
const ROOT_CHILD_LISTING_ATTEMPTS = 3;

/** When a container's child lane was last listed to its end, if ever. */
export type RootChildLaneCheckReader = (
  rootContainerId: string,
) => Promise<string | null>;

/**
 * Lists the account root's child lane until its check marker, which a
 * listing writes only once the server reports the lane drained, is newer
 * than this call. A failed request, a root still missing from the tree, and a
 * crawl that listed other lanes all leave the marker behind, so each reads as
 * "not listed" and never as "the root has no such child".
 */
async function confirmRootChildListing(input: {
  list: () => Promise<void>;
  readCheckedAt: RootChildLaneCheckReader;
  state: RemoteHydrationRefreshState;
}): Promise<boolean> {
  const { state } = input;
  const startedAt = Date.now();
  for (let attempt = 0; attempt < ROOT_CHILD_LISTING_ATTEMPTS; attempt += 1) {
    await input.list();
    if (!canRefreshRemoteHydration(state)) return false;
    const rootContainerId = resolveReconciledRootId(state);
    if (!rootContainerId) continue;
    const checkedAt = await input.readCheckedAt(rootContainerId);
    if (checkedAt !== null && Date.parse(checkedAt) >= startedAt) return true;
  }
  return false;
}

function queueAllRemoteHydrationParentIds(state: RemoteHydrationRefreshState) {
  state.containerParentIdsNeedingHydration.add(null);
  for (const containerId of state.containersById.keys()) {
    state.containerParentIdsNeedingHydration.add(containerId);
  }
}

function canRefreshRemoteHydration(
  state: RemoteHydrationRefreshState,
): boolean {
  return (
    ownsContainerStore(state) &&
    state.runtime.infra.dbStatus === "ready" &&
    state.initialized &&
    state.runtime.auth.isAuthenticated &&
    state.runtime.state.online
  );
}

export function refreshAllRemoteHydration(input: {
  reconnect?: ReconnectCrawl | undefined;
  onFullyHydrated?: (() => Promise<void> | void) | undefined;
  recreateOnFullyHydratedAfterReset?:
    | (() => () => Promise<void> | void)
    | undefined;
  requestHydration: RemoteHydrationRequester;
  resetAllLaneWatermarks?: boolean | undefined;
  retainOnReset?: boolean | undefined;
  scheduleSyncAfterHydration?: boolean | undefined;
  scheduleSyncOnHydrationChange?: boolean | undefined;
  state: RemoteHydrationRefreshState;
}): Promise<boolean> {
  const { requestHydration, state } = input;
  if (!canRefreshRemoteHydration(state)) {
    return Promise.resolve(false);
  }

  if (state.remoteHydrationPromise) {
    queueAllRemoteHydrationParentIds(state);
  }

  // An explicit refresh always re-lists the root discovery lane from the start.
  // A grant that makes a new top-level container reachable does not bump that
  // container's updatedAt, so a persisted watermark would hide it forever.
  return requestHydration({
    followDiscoveredParentLanes: true,
    reconnect: input.reconnect,
    onFullyHydrated: input.onFullyHydrated,
    recreateOnFullyHydratedAfterReset: input.recreateOnFullyHydratedAfterReset,
    ...(input.resetAllLaneWatermarks ? { resetAllLaneWatermarks: true } : {}),
    resetRootLaneWatermark: true,
    ...(input.retainOnReset === false ? { retainOnReset: false } : {}),
    scheduleSyncAfterHydration: input.scheduleSyncAfterHydration ?? true,
    ...(input.scheduleSyncOnHydrationChange === false
      ? { scheduleSyncOnHydrationChange: false }
      : {}),
  }).then(() => true);
}

export function refreshRootRemoteHydration(input: {
  confirmRootChildListing?: boolean | undefined;
  includeActiveRootChildLane?: boolean | undefined;
  /** Reads the root child lane's check marker; confirmation needs it. */
  readRootChildLaneCheckedAt?: RootChildLaneCheckReader | undefined;
  parentIds?: ReadonlyArray<string | null> | undefined;
  requestHydration: RemoteHydrationRequester;
  state: RemoteHydrationRefreshState;
}): Promise<boolean> {
  const { requestHydration, state } = input;
  if (!canRefreshRemoteHydration(state)) {
    return Promise.resolve(false);
  }

  if (input.includeActiveRootChildLane) {
    // Provisioned-system-container poll: it fires on a ~250ms interval until the
    // org-born slot (Trash) surfaces. List the reconciled server root's child
    // lane directly — resolved from the tree, NOT from runtime.state.containerId,
    // which after a cold-cache login is still the pre-auth device-first local root
    // that Trash does not live under — so Trash is pulled instead of the poll
    // spinning on a dead lane. Crucially do NOT reset the root-lane watermark on
    // this path: an unwatermarked re-list every tick makes hydrateRemoteContainers
    // count every listed container as "changed", re-running
    // updateSnapshot()+scheduleSync() on every tick and churning settling nodes'
    // sync badges for the whole poll window — the sidebar "You"/Trash flicker. The
    // stored watermark still surfaces Trash (a cold cache lists in full; a later
    // arrival advances the child lane past it).
    const list = () => {
      const activeRootChildLaneParentId =
        resolveActiveRootChildLaneParentId(state);
      return requestHydration({
        followDiscoveredParentLanes: false,
        parentIds: activeRootChildLaneParentId
          ? [null, activeRootChildLaneParentId]
          : [null],
      });
    };
    if (!input.confirmRootChildListing) return list().then(() => true);
    const readCheckedAt = input.readRootChildLaneCheckedAt;
    if (!readCheckedAt) return Promise.resolve(false);
    return confirmRootChildListing({ list, readCheckedAt, state });
  }

  // Automatic catch-up and the shared_with_you discovery event only need the
  // top-level lane, but they DO re-list it unwatermarked: a root newly shared with
  // the viewer does not bump the viewer's persisted root-lane watermark, so a
  // watermarked list would hide it forever. hydrateRemoteContainers then crawls a
  // freshly discovered root's child lane within the same pass. (The all-parent
  // traversal stays reserved for explicit user refresh in refreshAllRemoteHydration.)
  //
  // The resync_required handler also passes the affected containers' parent lanes.
  // A deleted nested container's tombstone is only returned by its
  // parent lane (rootDiscoveryVisible=false), never the root lane, so re-listing
  // that parent lane is what applies the tombstone and drops the stale container
  // without falling back to the full crawl. Those parent lanes keep their persisted
  // watermark (a deletion bumps the tombstone's updatedAt, so it still surfaces);
  // only the root lane is unwatermarked, for the newly-shared-root case above.
  const parentLanes = Array.from(
    new Set<string | null>([null, ...(input.parentIds ?? [])]),
  );
  return requestHydration({
    followDiscoveredParentLanes: false,
    parentIds: parentLanes,
    resetRootLaneWatermark: true,
  }).then(() => true);
}
