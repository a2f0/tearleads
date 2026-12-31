import type { ContainerNode } from "@tearleads/client-sdk";
import {
  deriveOrganizationSystemSlot,
  deriveOrganizationTrashSystemSlot,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { CONTACTS_CONTAINER_NAME } from "../systemContainers";

export type RestoredContactsLookupNode = Pick<
  ContainerNode,
  "id" | "organizationId" | "parentId" | "systemSlot"
> & {
  readonly name?: string | undefined;
  readonly syncState?: Pick<ContainerNode["syncState"], "status"> | undefined;
};

function isReservedOrganizationSystemSlot(
  systemSlot: ContainerSystemSlot,
  organizationId: string | null | undefined,
): boolean {
  if (!organizationId) return false;
  return (
    systemSlot === deriveOrganizationTrashSystemSlot(organizationId) ||
    systemSlot ===
      organizationRosterProfileContainerSystemSlot(organizationId) ||
    systemSlot ===
      deriveOrganizationSystemSlot({
        namespace: "tearleads.organization-metadata",
        organizationId,
      })
  );
}

/**
 * Matches a synced Contacts folder whose enrolled v2 slot cannot be derived
 * yet while this install is signed out without epoch-1 keys (for example,
 * right after restoring a backup offline on a new device).
 */
export function findRestoredSyncedContactsNode<
  T extends RestoredContactsLookupNode,
>(
  nodes: ReadonlyArray<T>,
  excludeSlot: ContainerSystemSlot,
  organizationId?: string | null | undefined,
  rootContainerId?: string | null | undefined,
): T | null {
  for (const node of nodes) {
    const slot = node.systemSlot ?? null;
    if (
      !slot ||
      slot === excludeSlot ||
      node.syncState?.status === "local-only" ||
      node.name !== CONTACTS_CONTAINER_NAME ||
      isReservedOrganizationSystemSlot(
        slot,
        node.organizationId || organizationId,
      )
    ) {
      continue;
    }
    if (rootContainerId != null) {
      if (node.parentId === rootContainerId) return node;
    } else if (
      organizationId == null ||
      node.organizationId === organizationId
    ) {
      return node;
    }
  }
  return null;
}
