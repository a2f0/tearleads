import type { DomainScope } from "../../data/shared/domainScope";
import { getCachedContainerWriterProjection } from "../../workflows/container-contents/container-state/projectionCache";
import {
  type ContainerContentsPersistence,
  defaultContainerContentsPersistence,
} from "../../workflows/container-contents/containerPersistence";
import { requestDocumentLaneListings } from "../../workflows/container-contents/documentDiscovery/documentLaneDiscovery";
import { getOrCreateDomainSyncCoordinator } from "../../workflows/sync/coordination";
import { persistContainerState } from "./containerState/containerStatePersistence";
import { createTreeRefreshMethods } from "./hydration/remoteHydrationRefresh";
import {
  deleteContainer,
  ensureSystemContainer,
  moveContainer,
  renameContainer,
} from "./operations";
import { createChildMethod } from "./operations/createChildMethod";
import { emptyTrash } from "./operations/emptyTrashOperation";
import {
  prepareContainerGroupRewrap,
  verifyContainerGroupRewrapCurrent,
} from "./operations/groupRewrapOperation";
import { purgeContainer } from "./operations/purgeContainerOperation";
import { chainPurgeAfterScopeMoves } from "./operations/purgeMoveSettlementOperation";
import { createContainerRecoveryMethods } from "./operations/recoveryOperations";
import { setContainerIcon } from "./operations/setContainerIconOperation";
import { setContainerPrimaryDocument } from "./operations/setContainerPrimaryDocumentOperation";
import {
  shareContainerWithGroup,
  shareContainerWithUser,
} from "./operations/shareOperations";
import { chainContainerWrite } from "./remoteWrites/localWriteQueue";
import { chainRemoteContainerTask } from "./remoteWrites/remoteWriteQueue";
import { captureContainerWriteGeneration } from "./remoteWrites/writeGeneration";
import {
  createContainerContentsStoreState,
  subscribeToContainerContentsStore,
  updateContainerContentsSnapshot,
  updateContainerContentsStorePersistence,
  updateContainerContentsStoreRuntime,
} from "./state";
import {
  type ContainerContentsStoreRuntime,
  type ContainerContentsStoreSyncAgent,
  type createContainerContentsStoreSyncAgent,
  prepareContainerContentsStoreSyncAgent,
} from "./syncAgent";
import { oweContainerMetadataRead } from "./syncAgent/metadataRevalidation";
import { findRootContainerState } from "./systemContainers/systemContainerLookup";
import type {
  ContainerContentsStore,
  ContainerContentsStoreOptions,
  ContainerContentsStoreState,
} from "./types";

const containerContentsStoresByScope = new WeakMap<
  DomainScope,
  ContainerContentsStoreEntry
>();

interface ContainerContentsStoreEntry {
  registerLane: () => void;
  isDisposed: () => boolean;
  requestDocumentPriming: () => void;
  store: ContainerContentsStore;
  updateOptions: (options: ContainerContentsStoreOptions) => void;
}

function applyContainerContentsStoreOptions(
  state: ContainerContentsStoreState,
  syncAgent: ContainerContentsStoreSyncAgent,
  options: ContainerContentsStoreOptions,
): void {
  if ("logLabel" in options) {
    state.logLabel = options.logLabel;
  }

  if ("persistence" in options) {
    updateContainerContentsStorePersistence(
      state,
      options.persistence ?? defaultContainerContentsPersistence,
      syncAgent,
    );
  }
}

function createContainerContentsStoreSyncHost(
  state: ContainerContentsStoreState,
): Parameters<typeof createContainerContentsStoreSyncAgent>[0]["host"] {
  return {
    persistContainerState: (
      containerState,
      patch,
      updateView,
      saveOptions,
      mutationOptions,
    ) =>
      persistContainerState(state, containerState, {
        patch,
        updateView,
        saveOptions,
        ...mutationOptions,
      }),
    requestDocumentPriming: () => {
      state.documentStoresNeedPriming = true;
    },
    // Durable only: the next catch-up, or the owed-lane resume, lists them.
    requestDocumentLaneListings: (containerIds) =>
      requestDocumentLaneListings(state.runtime.infra.execSql, containerIds),
    requestMetadataRevalidation: (request) =>
      oweContainerMetadataRead(state, request),
    updateSnapshot: () => updateContainerContentsSnapshot(state),
  };
}

type ContainerWriteMethods = Pick<
  ContainerContentsStore,
  | "createChild"
  | "deleteContainer"
  | "emptyTrash"
  | "ensureSystemContainer"
  | "moveContainer"
  | "prepareGroupRewrap"
  | "purgeContainer"
  | "renameContainer"
  | "setContainerIcon"
  | "setContainerPrimaryDocument"
  | "shareWithGroup"
  | "shareWithUser"
>;

// The group-rewrap builder verifies any required existing grant before capturing
// the container KEK, then returns a check/rewrap pair. A verified non-match is
// distinct from an unavailable preparation so security-critical callers can
// no-op unrelated groups without failing open for a real grant.
function createPrepareGroupRewrapMethod(
  state: ContainerContentsStoreState,
  syncAgent: ReturnType<typeof createContainerContentsStoreSyncAgent>,
): ContainerContentsStore["prepareGroupRewrap"] {
  return async (containerId, groupId, accessLevel, options) => {
    const preparation = await chainRemoteContainerTask(
      state,
      syncAgent,
      null,
      (isCurrent) =>
        prepareContainerGroupRewrap(
          state,
          containerId,
          groupId,
          accessLevel,
          options,
          isCurrent,
        ),
      containerId,
    );
    return preparation?.status === "prepared"
      ? {
          isCurrent: (
            expectedGroupHead,
            expectedContainerId,
            expectedOrganizationId,
          ) =>
            chainRemoteContainerTask(
              state,
              syncAgent,
              false,
              (isCurrent) =>
                verifyContainerGroupRewrapCurrent(
                  state,
                  containerId,
                  groupId,
                  accessLevel,
                  expectedGroupHead,
                  expectedContainerId,
                  expectedOrganizationId,
                  isCurrent,
                ),
              containerId,
            ),
          rewrap: () =>
            chainRemoteContainerTask(
              state,
              syncAgent,
              false,
              (isCurrent) =>
                shareContainerWithGroup(
                  state,
                  syncAgent,
                  containerId,
                  groupId,
                  accessLevel,
                  {
                    ...options,
                    knownContainerKeks: preparation.knownContainerKeks,
                    // A prepared re-wrap is grant-preserving by definition, so
                    // it never mints a grant and never needs the chosen name.
                    requireExistingGrant: true,
                  },
                  isCurrent,
                ),
              containerId,
              { preserveResultOnLocalWrite: true },
            ),
          status: "prepared" as const,
        }
      : (preparation ?? null);
  };
}

function createContainerSharingMethods(
  state: ContainerContentsStoreState,
  syncAgent: ContainerContentsStoreSyncAgent,
): Pick<ContainerWriteMethods, "shareWithUser" | "shareWithGroup"> {
  return {
    shareWithUser: (containerId, userId, accessLevel) =>
      chainRemoteContainerTask(
        state,
        syncAgent,
        false,
        async (isCurrent) => {
          // Sharing admits the recipient, so a pin observed on first sight is
          // not enough: a verified identity link (or this device's keys) must
          // have established it, or the full-bundle signed roster. The
          // check runs inside the write scope, which must still be current
          // once it returns.
          await state.runtime.requireVerifiedRecipient(userId, accessLevel);
          if (!isCurrent()) return false;
          return shareContainerWithUser(
            state,
            syncAgent,
            containerId,
            userId,
            accessLevel,
            isCurrent,
          );
        },
        containerId,
        { preserveResultOnLocalWrite: true },
      ),
    shareWithGroup: (containerId, groupId, accessLevel, options) =>
      chainRemoteContainerTask(
        state,
        syncAgent,
        false,
        (isCurrent) =>
          shareContainerWithGroup(
            state,
            syncAgent,
            containerId,
            groupId,
            accessLevel,
            options,
            isCurrent,
          ),
        containerId,
        { preserveResultOnLocalWrite: true },
      ),
  };
}

function createDeleteContainerMethod(
  state: ContainerContentsStoreState,
  syncAgent: ContainerContentsStoreSyncAgent,
): ContainerContentsStore["deleteContainer"] {
  return (containerId) => {
    const current = captureContainerWriteGeneration(state);
    const remoteDelete = () =>
      chainRemoteContainerTask(
        state,
        syncAgent,
        null,
        (isCurrent) =>
          deleteContainer(state, syncAgent, containerId, isCurrent),
        containerId,
      ).then((node) => node !== null);
    if (state.containersById.get(containerId)?.record.documentId)
      return remoteDelete();
    let promoted = false;
    return chainContainerWrite(
      state,
      (isCurrent) => {
        // Promotion can win while this local operation was queued. Hand it to
        // the remote queue after releasing the local chain, before any HTTP I/O.
        promoted = Boolean(
          state.containersById.get(containerId)?.record.documentId,
        );
        return promoted
          ? Promise.resolve(null)
          : deleteContainer(state, syncAgent, containerId, isCurrent);
      },
      [containerId],
    ).then((node) => (promoted && current() ? remoteDelete() : node !== null));
  };
}

function createEnsureSystemContainerMethod(
  state: ContainerContentsStoreState,
  syncAgent: ContainerContentsStoreSyncAgent,
): ContainerContentsStore["ensureSystemContainer"] {
  return (systemSlot, name, options) => {
    const work = (isCurrent: () => boolean) =>
      ensureSystemContainer(
        state,
        syncAgent,
        systemSlot,
        name,
        options,
        isCurrent,
      );
    const rootId = findRootContainerState(state)?.container.id;
    return options?.deferRemoteBootstrap
      ? chainContainerWrite(state, work, [])
      : chainRemoteContainerTask(
          state,
          syncAgent,
          null,
          work,
          rootId ? { rootId, systemSlot } : undefined,
        );
  };
}

export function createContainerWriteMethods(
  state: ContainerContentsStoreState,
  syncAgent: ReturnType<typeof createContainerContentsStoreSyncAgent>,
): ContainerWriteMethods {
  return {
    ...createContainerSharingMethods(state, syncAgent),
    createChild: createChildMethod(state, syncAgent),
    deleteContainer: createDeleteContainerMethod(state, syncAgent),
    purgeContainer: (containerId, options) =>
      chainPurgeAfterScopeMoves(
        state,
        syncAgent,
        containerId,
        options,
        (isCurrent) =>
          purgeContainer(state, syncAgent, containerId, options, isCurrent),
      ),
    emptyTrash: (trashContainerId, options) =>
      chainPurgeAfterScopeMoves(
        state,
        syncAgent,
        trashContainerId,
        options,
        (isCurrent) =>
          emptyTrash(state, syncAgent, trashContainerId, options, isCurrent),
      ),
    ensureSystemContainer: createEnsureSystemContainerMethod(state, syncAgent),
    moveContainer: (containerId, parentId) =>
      chainContainerWrite(
        state,
        (isCurrent) =>
          moveContainer(state, syncAgent, containerId, parentId, isCurrent),
        [containerId, parentId],
        containerId,
      ),
    prepareGroupRewrap: createPrepareGroupRewrapMethod(state, syncAgent),
    renameContainer: (containerId, name) =>
      chainContainerWrite(
        state,
        (isCurrent) =>
          renameContainer(state, syncAgent, containerId, name, isCurrent),
        [containerId],
      ),
    setContainerPrimaryDocument: (containerId, documentId) =>
      chainContainerWrite(
        state,
        (isCurrent) =>
          setContainerPrimaryDocument(
            state,
            syncAgent,
            containerId,
            documentId,
            isCurrent,
          ),
        [containerId],
      ),
    setContainerIcon: (containerId, icon) =>
      chainContainerWrite(
        state,
        (isCurrent) =>
          setContainerIcon(state, syncAgent, containerId, icon, isCurrent),
        [containerId],
      ),
  };
}

function createContainerContentsStoreEntry(
  initialRuntime: ContainerContentsStoreRuntime,
  persistence: ContainerContentsPersistence = defaultContainerContentsPersistence,
  options: ContainerContentsStoreOptions = {},
): ContainerContentsStoreEntry {
  const state = createContainerContentsStoreState(
    initialRuntime,
    options.persistence ?? persistence,
    options.logLabel,
  );
  const { agent: syncAgent, registerLane } =
    prepareContainerContentsStoreSyncAgent({
      host: createContainerContentsStoreSyncHost(state),
      state,
    });
  const coordinator = getOrCreateDomainSyncCoordinator(
    initialRuntime.state.domainScope,
  );
  const writeMethods = createContainerWriteMethods(state, syncAgent);

  return {
    registerLane,
    isDisposed: coordinator.isDisposed,
    requestDocumentPriming: () => {
      state.documentStoresNeedPriming = true;
      syncAgent.scheduleSync();
    },
    store: {
      ...writeMethods,
      ...createContainerRecoveryMethods(state),
      ...createTreeRefreshMethods(state, syncAgent),
      // Force an on-demand local SQLite re-read (see the interface doc): arm the
      // gate refreshLocalContainerStates otherwise requires, which the runtime
      // auto-arms only on a context transition an on-demand caller cannot rely on.
      refreshLocalContainers: () => {
        state.localContainersNeedRefresh = true;
        return syncAgent.refreshLocalContainers();
      },
      requestSync: () => syncAgent.scheduleSync(),
      getCachedContainerWriterProjection: (containerId) => {
        const container = state.containersById.get(containerId);
        return container ? getCachedContainerWriterProjection(container) : null;
      },
      getSnapshot: () => state.snapshot,
      subscribe: (listener) =>
        subscribeToContainerContentsStore(state, listener),
      updateRuntime: (runtime) =>
        updateContainerContentsStoreRuntime(state, runtime, syncAgent),
    },
    updateOptions: (nextOptions) =>
      applyContainerContentsStoreOptions(state, syncAgent, nextOptions),
  };
}

export function createContainerContentsStore(
  initialRuntime: ContainerContentsStoreRuntime,
  persistence: ContainerContentsPersistence = defaultContainerContentsPersistence,
  options: ContainerContentsStoreOptions = {},
): ContainerContentsStore {
  const entry = createContainerContentsStoreEntry(
    initialRuntime,
    persistence,
    options,
  );
  entry.registerLane();
  if (entry.isDisposed())
    throw new Error("Container scope retired during registration");
  return entry.store;
}

export function getOrCreateContainerContentsStore(
  domainScope: DomainScope,
  runtime: ContainerContentsStoreRuntime,
  options: ContainerContentsStoreOptions = {},
): ContainerContentsStore {
  const existingEntry = containerContentsStoresByScope.get(domainScope);
  if (existingEntry && !existingEntry.isDisposed()) {
    existingEntry.updateOptions(options);
    return existingEntry.store;
  }

  const nextEntry = createContainerContentsStoreEntry(
    runtime,
    defaultContainerContentsPersistence,
    options,
  );
  containerContentsStoresByScope.set(domainScope, nextEntry);
  // Registering the lane publishes a snapshot and can synchronously reopen this tree.
  nextEntry.registerLane();
  const current = containerContentsStoresByScope.get(domainScope);
  if (!current || current.isDisposed())
    throw new Error("Container scope retired during registration");
  return current.store;
}

/** Re-arm priming after a local deletion so the next pass re-creates still-listed documents.
 * A new store already primes its documents on startup. */
export function requestContainerContentsDocumentPriming(
  domainScope: DomainScope,
): boolean {
  const entry = containerContentsStoresByScope.get(domainScope);
  if (!entry) {
    return false;
  }

  entry.requestDocumentPriming();
  return true;
}
