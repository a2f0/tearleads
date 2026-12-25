import { findUserSystemContainerNode } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  allUserSystemContainerSlots,
  findUserSystemContainer,
  type UserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";

interface ContactsFoldScope {
  readonly allowLegacyPersonalContacts?: boolean | undefined;
  readonly currentOrganizationId: string | null | undefined;
  readonly currentRootContainerId: string | null | undefined;
  readonly snapshotNodes: ReadonlyArray<ContainerNode>;
  readonly systemContainers: ReadonlyArray<UserSystemContainer>;
}

/**
 * This device's local-only Contacts copies that the account's folder
 * supersedes: every slot this install derives for Contacts, apart from the
 * slot of the folder in use. A copy on that same slot is the folder's twin,
 * which the engine folds by itself.
 */
function findSupersededCopies(
  scope: ContactsFoldScope,
  contacts: UserSystemContainer,
  accountFolder: ContainerNode,
): ContainerNode[] {
  const derivedSlots = new Set(allUserSystemContainerSlots(contacts));
  return scope.snapshotNodes.filter(
    (node) =>
      node.id !== accountFolder.id &&
      node.syncState.status === "local-only" &&
      node.systemSlot != null &&
      node.systemSlot !== accountFolder.systemSlot &&
      derivedSlots.has(node.systemSlot) &&
      (node.parentId === scope.currentRootContainerId ||
        (scope.currentOrganizationId != null &&
          node.organizationId === scope.currentOrganizationId)),
  );
}

/**
 * The account's Contacts folder and the local-only copies to fold into it, or
 * null while the device does not know one under the current root. Whichever
 * slot the folder is on, and however this install found it (by a slot it
 * derives, or by name), it is the one in use.
 */
export function planContactsFolds(scope: ContactsFoldScope): {
  readonly contacts: UserSystemContainer;
  readonly copies: ReadonlyArray<ContainerNode>;
  readonly folderId: string;
  readonly folderSlot: UserSystemContainer["systemSlot"];
} | null {
  const contacts = findUserSystemContainer(scope.systemContainers, "contacts");
  if (!contacts) return null;
  const folder = findUserSystemContainerNode(
    scope.snapshotNodes,
    contacts,
    scope.currentOrganizationId,
    scope.currentRootContainerId,
    { allowLegacyPersonalContacts: scope.allowLegacyPersonalContacts },
  );
  if (
    !folder?.systemSlot ||
    folder.syncState.status === "local-only" ||
    folder.parentId !== scope.currentRootContainerId
  ) {
    return null;
  }
  return {
    contacts,
    copies: findSupersededCopies(scope, contacts, folder),
    folderId: folder.id,
    folderSlot: folder.systemSlot,
  };
}

/**
 * Brings contacts that this device made before it knew the account's Contacts
 * folder into that folder. The engine moves the documents under their own ids
 * and removes the copy in one step, once it has proof of the folder's role.
 * Until then the copy stays, and the next change of the tree tries again.
 */
export function useFoldSupersededContacts(
  input: ContactsFoldScope & {
    readonly enabled: boolean;
    readonly isAuthenticated: boolean;
    readonly logError: (message: string | Error, cause?: unknown) => void;
    readonly snapshotReady: boolean;
    readonly store: Pick<ContainerContentsStore, "ensureSystemContainer">;
  },
): void {
  const {
    allowLegacyPersonalContacts,
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    isAuthenticated,
    logError,
    snapshotNodes,
    snapshotReady,
    store,
    systemContainers,
  } = input;
  const foldingRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!enabled || !isAuthenticated || !snapshotReady) return;
    const plan = planContactsFolds({
      allowLegacyPersonalContacts,
      currentOrganizationId,
      currentRootContainerId,
      snapshotNodes,
      systemContainers,
    });
    const folding = foldingRef.current;
    for (const copy of plan?.copies ?? []) {
      if (!plan || folding.has(copy.id)) continue;
      folding.add(copy.id);
      void store
        .ensureSystemContainer(plan.folderSlot, plan.contacts.name, {
          deferRemoteSync: true,
          localCopyId: copy.id,
        })
        .catch((error: unknown) => {
          logError("Failed to fold a local Contacts folder", error);
        })
        .finally(() => folding.delete(copy.id));
    }
  }, [
    allowLegacyPersonalContacts,
    currentOrganizationId,
    currentRootContainerId,
    enabled,
    isAuthenticated,
    logError,
    snapshotNodes,
    snapshotReady,
    store,
    systemContainers,
  ]);
}
