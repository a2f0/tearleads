import { chainContainerWrite } from "../remoteWrites/localWriteQueue";
import { chainRemoteContainerTask } from "../remoteWrites/remoteWriteQueue";
import type { ContainerContentsStoreSyncAgent } from "../syncAgent";
import { findRootContainerState } from "../systemContainers/systemContainerLookup";
import { reslotLocalSystemContainer } from "../systemContainers/systemContainerReslot";
import type {
  ContainerContentsStore,
  ContainerContentsStoreState,
} from "../types";
import { ensureSystemContainer } from ".";

type SystemContainerMethods = Pick<
  ContainerContentsStore,
  "ensureSystemContainer" | "reslotLocalSystemContainer"
>;

/**
 * The store's system container writes. A deferred ensure and a slot move
 * touch only this device, so they queue behind other local writes; an ensure
 * that may reach the server takes the remote queue for its root and slot.
 */
export function createSystemContainerMethods(
  state: ContainerContentsStoreState,
  syncAgent: ContainerContentsStoreSyncAgent,
): SystemContainerMethods {
  return {
    ensureSystemContainer: (systemSlot, name, options) => {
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
    },
    reslotLocalSystemContainer: (containerId, systemSlot) =>
      chainContainerWrite(
        state,
        (isCurrent) =>
          reslotLocalSystemContainer(
            state,
            syncAgent,
            containerId,
            systemSlot,
            isCurrent,
          ),
        [containerId],
      ),
  };
}
