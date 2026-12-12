import type { ContainerNode } from "@tearleads/client-sdk";
import {
  deriveOrganizationSystemSlot,
  deriveOrganizationTrashSystemSlot,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  CONTACTS_CONTAINER_NAME,
  type UserSystemContainer,
} from "./systemContainers";

// One account's installs derive the Contacts slot in two versions (see
// deriveUserSystemContainers). These helpers are how an install that cannot
// derive the earlier one still finds, or waits for, a folder on it.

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

function isLegacyPersonalContactsCandidate(
  node: Pick<ContainerNode, "organizationId" | "systemSlot"> & {
    readonly name?: string | undefined;
  },
  excludeSlot: ContainerSystemSlot,
  organizationId: string | null | undefined,
): boolean {
  const slot = node.systemSlot ?? null;
  if (!slot || slot === excludeSlot || node.name !== CONTACTS_CONTAINER_NAME) {
    return false;
  }
  return !isReservedOrganizationSystemSlot(
    slot,
    node.organizationId || organizationId,
  );
}

/**
 * Finds an existing legacy v1 Contacts folder in the user's personal
 * organization for seedless installs (which hold only the epoch-1 v2 key and
 * never the root signing private key). Scoped strictly to personal-org callers,
 * where only the user's own devices can sign and encrypt children under root.
 */
export function findLegacyPersonalContactsNode<
  T extends Pick<
    ContainerNode,
    "id" | "organizationId" | "parentId" | "systemSlot"
  > & { readonly name?: string | undefined },
>(
  nodes: ReadonlyArray<T>,
  excludeSlot: ContainerSystemSlot,
  organizationId?: string | null | undefined,
  rootContainerId?: string | null | undefined,
): T | null {
  let fallback: T | null = null;
  for (const node of nodes) {
    if (!isLegacyPersonalContactsCandidate(node, excludeSlot, organizationId)) {
      continue;
    }
    if (rootContainerId != null && node.parentId === rootContainerId) {
      return node;
    }
    const matchesOrg =
      organizationId != null
        ? node.organizationId === organizationId
        : rootContainerId == null;
    if (matchesOrg) fallback ??= node;
  }
  return fallback;
}

/**
 * Whether the account root holds a system folder this install cannot yet tell
 * apart from Contacts. An install with no earlier-version slot to derive
 * (seedless, or still waiting for its keys) recognises an earlier-version
 * Contacts folder only by its name, and a listed folder has no name until its
 * metadata downloads. Until then nothing may decide that the account has no
 * Contacts folder: creating one would give the account a second.
 *
 * A system slot exists only on a child of a root, so the folder's
 * organization places it as well as its parent does. The root id this
 * install holds can still be its own pre-sign-in root while the listing is of
 * the account's, and matching the parent alone would then miss the folder.
 */
export function awaitsRootSystemFolderNames(
  nodes: ReadonlyArray<
    Pick<ContainerNode, "metadataReady" | "organizationId" | "parentId"> & {
      readonly systemSlot?: ContainerNode["systemSlot"] | undefined;
    }
  >,
  contactsContainer: Pick<
    UserSystemContainer,
    "legacySystemSlots" | "systemSlot"
  >,
  organizationId: string | null | undefined,
  rootContainerId: string | null | undefined,
): boolean {
  if (contactsContainer.legacySystemSlots?.length) return false;
  return nodes.some(
    (node) =>
      ((rootContainerId != null && node.parentId === rootContainerId) ||
        (organizationId != null && node.organizationId === organizationId)) &&
      node.metadataReady === false &&
      node.systemSlot != null &&
      node.systemSlot !== contactsContainer.systemSlot &&
      !isReservedOrganizationSystemSlot(
        node.systemSlot,
        node.organizationId || organizationId,
      ),
  );
}
