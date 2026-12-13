import { EXPLORER_TRASH_CONTAINER_ICON } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useEffect } from "react";

/**
 * Queues the upload of a Trash folder the signed-in device still holds on
 * its own, once it is the folder open in Explorer, which calls this.
 *
 * Contacts is not uploaded from here, whichever slot its copy is on. Only
 * the system bootstrap uploads it: it first asks the account whether it
 * already has a Contacts folder, and moves a first launch's copy to the slot
 * every install uploads. A copy queued from here would skip both, and could
 * give the account a second Contacts folder.
 */
export function useUploadSelectedTrash(input: {
  readonly activeContainerNode: ContainerNode | undefined;
  readonly ensureSystemContainer: ContainerContentsStore["ensureSystemContainer"];
  readonly isAuthenticated: boolean;
  readonly trashSystemSlot: ContainerNode["systemSlot"];
}): void {
  const {
    activeContainerNode: node,
    ensureSystemContainer,
    isAuthenticated,
    trashSystemSlot,
  } = input;
  useEffect(() => {
    const activeSystemSlot = node?.systemSlot ?? null;
    if (
      !isAuthenticated ||
      !node ||
      !activeSystemSlot ||
      activeSystemSlot !== trashSystemSlot ||
      node.syncState.status !== "local-only"
    ) {
      return;
    }
    void ensureSystemContainer(activeSystemSlot, node.name, {
      deferRemoteBootstrap: true,
      icon: EXPLORER_TRASH_CONTAINER_ICON,
      skipAdvancedManagedRoot: true,
    }).catch(() => undefined);
  }, [ensureSystemContainer, isAuthenticated, node, trashSystemSlot]);
}
