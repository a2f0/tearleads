import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { hasRemoteContainerMetadataState } from "../../../workflows/container-contents/remoteHydration";
import { reconcileLocalOnlySystemContainers } from "../../../workflows/container-contents/remoteHydration/reconciliation";
import { persistContainerState } from "../containerState/containerStatePersistence";
import { getContainerContentsStoreLogLabel } from "../logLabel";
import { invalidateRemoteSystemContainerWrite } from "../remoteWrites/remoteWriteGuards";
import type { ContainerWriteGuard } from "../remoteWrites/writeGeneration";
import { updateContainerContentsSnapshot } from "../state";
import type {
  ContainerContentsStoreSyncAgent,
  ContainerState,
} from "../syncAgent";
import type { ContainerContentsStoreState } from "../types";
import { toContainerNode } from "../utils";

function hasRemoteIdentity(containerState: ContainerState): boolean {
  const { container, record } = containerState;
  return Boolean(
    record.documentId ||
      container.metadataDocumentId ||
      container.serverCreatedAt,
  );
}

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
  const { container } = containerState;
  if (hasRemoteIdentity(containerState)) return false;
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
 * re-homed under their own ids and the copy is gone. Null when the fold is
 * not allowed (the account's container has no verified creator role yet);
 * the copy is then untouched.
 */
async function foldIntoAccountContainer(input: {
  readonly accountState: ContainerState;
  readonly containerState: ContainerState;
  readonly isCurrent: ContainerWriteGuard;
  readonly state: ContainerContentsStoreState;
  readonly syncAgent: ContainerContentsStoreSyncAgent;
}) {
  const { accountState, containerState, isCurrent, state, syncAgent } = input;
  const localId = containerState.container.id;
  const folded = await reconcileLocalOnlySystemContainers({
    isCurrent,
    movingOntoSlot: containerState,
    remoteSystemState: accountState,
    state,
  });
  if (folded === 0 || !isCurrent()) return null;
  // The fold takes every local copy on the slot. Whatever it folded is gone
  // from the tree and its documents are the account container's to sync.
  state.documentStoresNeedPriming = true;
  updateContainerContentsSnapshot(state);
  syncAgent.scheduleSync();
  // This copy must be among them to count as moved.
  return state.containersById.has(localId)
    ? null
    : toContainerNode(accountState);
}

/**
 * The never-uploaded system child to move, read after the check that it was
 * never uploaded: a listing may change the tree during that check. Nothing
 * awaits between this read and the write that follows it.
 */
async function readMovableCopy(
  state: ContainerContentsStoreState,
  containerId: string,
  isCurrent: ContainerWriteGuard,
): Promise<{
  readonly containerState: ContainerState;
  readonly parentId: string;
  readonly previousSlot: ContainerSystemSlot;
} | null> {
  const candidate = state.containersById.get(containerId);
  if (!candidate?.container.systemSlot || !candidate.container.parentId) {
    return null;
  }
  const previousSlot = candidate.container.systemSlot;
  const neverUploaded = await hasNeverBeenUploaded(state, candidate);
  if (!neverUploaded || !isCurrent()) return null;
  // A listing updates a container's state in place, so the same object can
  // have gained a remote identity, or another slot or parent, meanwhile.
  const containerState = state.containersById.get(containerId);
  const parentId = containerState?.container.parentId;
  return containerState === candidate &&
    !hasRemoteIdentity(containerState) &&
    containerState.container.systemSlot === previousSlot &&
    parentId
    ? { containerState, parentId, previousSlot }
    : null;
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
  const held = state.containersById.get(containerId);
  if (held?.container.systemSlot === systemSlot) return toContainerNode(held);
  const movable = await readMovableCopy(state, containerId, isCurrent);
  if (!movable) return null;
  const { containerState, parentId, previousSlot } = movable;
  const sibling = findSiblingOnSlot(state, containerState, systemSlot);
  if (sibling && !hasRemoteContainerMetadataState(sibling)) return null;
  // An online ensure of the slot in flight would add a second container on
  // it; its result no longer describes the tree.
  invalidateRemoteSystemContainerWrite(state, parentId, systemSlot);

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
