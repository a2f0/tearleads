import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { persistContainerState } from "../containerState/containerStatePersistence";
import { getContainerContentsStoreLogLabel } from "../logLabel";
import type { ContainerWriteGuard } from "../remoteWrites/writeGeneration";
import type { ContainerState } from "../syncAgent";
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

function holdsSlotBesideIt(
  state: ContainerContentsStoreState,
  containerState: ContainerState,
  systemSlot: ContainerSystemSlot,
): boolean {
  for (const other of state.containersById.values()) {
    if (
      other !== containerState &&
      other.container.systemSlot === systemSlot &&
      other.container.parentId === containerState.container.parentId
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Moves a system container this device has never uploaded onto another
 * system slot. The container keeps its id, its parent and its documents, so
 * nothing that shows it changes; only the slot its create will name does. A
 * later listing that finds the account's container on the new slot folds this
 * one into it, as it folds any local copy of a slot.
 *
 * Null when the container is not a system child, may already be known to the
 * server on its slot, or has a sibling on the new slot.
 */
export async function reslotLocalSystemContainer(
  state: ContainerContentsStoreState,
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
  if (holdsSlotBesideIt(state, containerState, systemSlot)) return null;
  const neverUploaded = await hasNeverBeenUploaded(state, containerState);
  if (!neverUploaded || !isCurrent()) return null;

  const persisted = await persistContainerState(state, containerState, {
    isCurrent,
    patch: { systemSlot },
  });
  if (persisted.status !== "persisted" || !isCurrent()) return null;
  state.runtime.util.log(
    `${getContainerContentsStoreLogLabel(state)}: moved local system container ${containerId} from slot "${previousSlot}" to "${systemSlot}"`,
  );
  return toContainerNode(containerState);
}
