import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { hasRemoteContainerMetadataState } from "../../../workflows/container-contents/remoteHydration";
import { reconcileLocalOnlySystemContainers } from "../../../workflows/container-contents/remoteHydration/reconciliation";
import { persistContainerState } from "../containerState/containerStatePersistence";
import { getContainerContentsStoreLogLabel } from "../logLabel";
import type { ContainerWriteGuard } from "../remoteWrites/writeGeneration";
import { updateContainerContentsSnapshot } from "../state";
import type {
  ContainerContentsStoreSyncAgent,
  ContainerState,
} from "../syncAgent";
import type { ContainerContentsStoreState } from "../types";
import { toContainerNode } from "../utils";

/**
 * The server may know a container on its slot once its create has been
 * queued: a queued create can be in flight, or have committed with its
 * response lost. Only a container with neither a remote identity nor a queued
 * create is certain to exist on this device alone.
 */
async function hasNeverBeenUploaded(
  state: ContainerContentsStoreState,
  containerState: ContainerState,
): Promise<boolean> {
  const { container, record } = containerState;
  if (
    record.documentId ||
    container.metadataDocumentId ||
    container.serverCreatedAt
  ) {
    return false;
  }
  const createIntents = await state.persistence.listPendingCreateIntents(
    state.runtime.infra.execSql,
  );
  return !createIntents.some((intent) => intent.containerId === container.id);
}

function findSiblingOnSlot(
  state: ContainerContentsStoreState,
  containerState: ContainerState,
  systemSlot: ContainerSystemSlot,
): ContainerState | null {
  for (const other of state.containersById.values()) {
    if (
      other !== containerState &&
      other.container.systemSlot === systemSlot &&
      other.container.parentId === containerState.container.parentId
    ) {
      return other;
    }
  }
  return null;
}

/**
 * Folds the copy into the account's container on the slot it moves to, as
 * a listing folds any local copy of a slot: its documents and children are
 * re-homed under their own ids and the copy is gone. The fold decides by
 * slot, so the copy takes the slot in memory for it, and takes its own back
 * when the fold is not allowed (the account's container has no verified
 * creator role yet).
 */
async function foldIntoAccountContainer(input: {
  readonly accountState: ContainerState;
  readonly containerState: ContainerState;
  readonly isCurrent: ContainerWriteGuard;
  readonly state: ContainerContentsStoreState;
  readonly syncAgent: ContainerContentsStoreSyncAgent;
}) {
  const { accountState, containerState, isCurrent, state, syncAgent } = input;
  const local = containerState.container;
  containerState.container = {
    ...local,
    systemSlot: accountState.container.systemSlot ?? null,
  };
  let folded = 0;
  try {
    folded = await reconcileLocalOnlySystemContainers({
      isCurrent,
      remoteSystemState: accountState,
      state,
    });
  } finally {
    if (state.containersById.get(local.id) === containerState) {
      containerState.container = local;
    }
  }
  if (folded === 0 || !isCurrent()) return null;
  state.documentStoresNeedPriming = true;
  updateContainerContentsSnapshot(state);
  syncAgent.scheduleSync();
  return toContainerNode(accountState);
}

/**
 * Moves a system container this device has never uploaded onto another
 * system slot.
 *
 * When nothing holds that slot, the container keeps its id, its parent and
 * its documents, so nothing that shows it changes; only the slot its create
 * will name does. When the account's container already holds the slot, the
 * copy folds into it at once and the account's node is returned.
 *
 * Null when the container is not a system child, may already be known to the
 * server on its slot, has a local sibling on the new slot, or cannot fold
 * into the account's container yet.
 */
export async function reslotLocalSystemContainer(
  state: ContainerContentsStoreState,
  syncAgent: ContainerContentsStoreSyncAgent,
  containerId: string,
  systemSlot: ContainerSystemSlot,
  isCurrent: ContainerWriteGuard = () => true,
) {
  if (state.runtime.infra.dbStatus !== "ready" || !state.snapshot.ready) {
    return null;
  }
  const containerState = state.containersById.get(containerId);
  const previousSlot = containerState?.container.systemSlot ?? null;
  if (
    !containerState ||
    previousSlot === null ||
    containerState.container.parentId === null
  ) {
    return null;
  }
  if (previousSlot === systemSlot) return toContainerNode(containerState);
  const sibling = findSiblingOnSlot(state, containerState, systemSlot);
  if (sibling && !hasRemoteContainerMetadataState(sibling)) return null;
  const neverUploaded = await hasNeverBeenUploaded(state, containerState);
  if (!neverUploaded || !isCurrent()) return null;

  const logLabel = getContainerContentsStoreLogLabel(state);
  if (sibling) {
    const account = await foldIntoAccountContainer({
      accountState: sibling,
      containerState,
      isCurrent,
      state,
      syncAgent,
    });
    if (account) {
      state.runtime.util.log(
        `${logLabel}: folded local system container ${containerId} on slot "${previousSlot}" into ${account.id} on "${systemSlot}"`,
      );
    }
    return account;
  }
  const persisted = await persistContainerState(state, containerState, {
    isCurrent,
    patch: { systemSlot },
  });
  if (persisted.status !== "persisted" || !isCurrent()) return null;
  state.runtime.util.log(
    `${logLabel}: moved local system container ${containerId} from slot "${previousSlot}" to "${systemSlot}"`,
  );
  return toContainerNode(containerState);
}
