import type {
  ContainerContentsContextValue,
  ContainerNode,
} from "@tearleads/client-sdk";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { findLegacyPersonalContactsNode } from "../contactsSlotVersions";
import {
  allUserSystemContainerSlots,
  CONTACTS_CONTAINER_NAME,
  findUserSystemContainer,
  isTrashSystemContainerNode,
  isUnderForeignSharedRoot,
  type UserSystemContainer,
} from "../systemContainers";

type TrashLookupNode = Pick<
  ContainerNode,
  "id" | "organizationId" | "parentId" | "systemSlot"
>;

const SYSTEM_NODE_SYNC_STATUS_RANK = {
  synced: 4,
  pending: 3,
  blocked: 2,
  error: 1,
  "local-only": 0,
} as const satisfies Record<ContainerNode["syncState"]["status"], number>;

function explorerSystemNodeKey(
  node: ContainerNode,
  systemSlot: ContainerSystemSlot,
): string {
  return `${node.organizationId ?? node.parentId ?? ""}\u0000${systemSlot}`;
}

function shouldShowExplorerSystemSlot(
  node: ContainerNode,
  visibleSystemSlots?: ReadonlySet<ContainerSystemSlot>,
  currentOrganizationId?: string | null,
): boolean {
  const systemSlot = node.systemSlot ?? null;
  if (!systemSlot) {
    return true;
  }

  if (
    node.organizationId &&
    systemSlot === deriveOrganizationTrashSystemSlot(node.organizationId)
  )
    return true;
  const foreign = isUnderForeignSharedRoot({
    currentOrganizationId,
    organizationId: node.organizationId,
  });
  if (
    foreign &&
    currentOrganizationId &&
    systemSlot === deriveOrganizationTrashSystemSlot(currentOrganizationId)
  )
    return false;
  if (visibleSystemSlots?.has(systemSlot)) return true;
  return (
    (foreign || !visibleSystemSlots?.size) &&
    node.name === CONTACTS_CONTAINER_NAME
  );
}

function shouldPreferExplorerSystemNode(
  currentNode: ContainerNode,
  candidateNode: ContainerNode,
): boolean {
  const currentRank =
    SYSTEM_NODE_SYNC_STATUS_RANK[currentNode.syncState.status];
  const candidateRank =
    SYSTEM_NODE_SYNC_STATUS_RANK[candidateNode.syncState.status];
  if (candidateRank !== currentRank) {
    return candidateRank > currentRank;
  }

  const currentTime = currentNode.updatedAt ?? currentNode.createdAt ?? "";
  const candidateTime =
    candidateNode.updatedAt ?? candidateNode.createdAt ?? "";
  if (candidateTime !== currentTime) {
    return candidateTime > currentTime;
  }

  return candidateNode.id < currentNode.id;
}

function hasUnhydratedAncestor(
  node: ContainerNode,
  nodesById: ReadonlyMap<string, ContainerNode>,
): boolean {
  let ancestor: ContainerNode | undefined = node;
  const visited = new Set<string>();
  while (ancestor && !visited.has(ancestor.id)) {
    if (ancestor.metadataReady === false) return true;
    visited.add(ancestor.id);
    ancestor = ancestor.parentId ? nodesById.get(ancestor.parentId) : undefined;
  }
  return false;
}

function replacePreferredSystemNode(
  visibleNodes: ContainerNode[],
  existingIndex: number,
  node: ContainerNode,
): void {
  const existingNode = visibleNodes[existingIndex];
  if (existingNode && shouldPreferExplorerSystemNode(existingNode, node)) {
    visibleNodes[existingIndex] = node;
  }
}

export function getVisibleExplorerNodes(
  nodes: ContainerContentsContextValue["nodes"] | null | undefined,
  visibleSystemSlots?: ReadonlySet<ContainerSystemSlot>,
  currentOrganizationId?: string | null,
  includePendingMetadata = false,
): ContainerContentsContextValue["nodes"] {
  const nodesById = new Map((nodes ?? []).map((node) => [node.id, node]));
  const visibleNodes: ContainerNode[] = [];
  const systemNodeIndexes = new Map<string, number>();

  for (const node of nodes ?? []) {
    if (!includePendingMetadata && hasUnhydratedAncestor(node, nodesById))
      continue;
    const systemSlot = node.systemSlot ?? null;
    if (
      !shouldShowExplorerSystemSlot(
        node,
        visibleSystemSlots,
        currentOrganizationId,
      )
    ) {
      continue;
    }

    if (!systemSlot) {
      visibleNodes.push(node);
      continue;
    }

    const systemNodeKey = explorerSystemNodeKey(node, systemSlot);
    const existingIndex = systemNodeIndexes.get(systemNodeKey);
    if (existingIndex === undefined) {
      systemNodeIndexes.set(systemNodeKey, visibleNodes.length);
      visibleNodes.push(node);
      continue;
    }

    replacePreferredSystemNode(visibleNodes, existingIndex, node);
  }

  return visibleNodes;
}

// The minimal node shape this slot lookup reads. Generic over it so the narrow
// Contacts lookup nodes (a Pick) can reuse the same resolver while Explorer
// callers, passing full ContainerNodes, keep the full-node return.
type SystemContainerLookupNode = Pick<
  ContainerNode,
  "id" | "organizationId" | "parentId" | "systemSlot"
> & {
  readonly name?: string | undefined;
  readonly syncState?: Pick<ContainerNode["syncState"], "status"> | undefined;
};

function findExplorerSystemNodeForSingleSlot<
  T extends SystemContainerLookupNode,
>(
  nodes: ReadonlyArray<T>,
  systemSlot: ContainerSystemSlot,
  organizationId?: string | null | undefined,
  rootContainerId?: string | null | undefined,
  excludeLocalOnly = false,
): T | null {
  let fallback: T | null = null;
  for (const node of nodes) {
    if (
      node.systemSlot !== systemSlot ||
      (excludeLocalOnly && node.syncState?.status === "local-only")
    )
      continue;
    if (rootContainerId != null && node.parentId === rootContainerId)
      return node;
    if (
      rootContainerId != null
        ? organizationId != null && node.organizationId === organizationId
        : organizationId == null || node.organizationId === organizationId
    ) {
      fallback ??= node;
    }
  }
  return fallback;
}

export function findExplorerSystemNode<T extends SystemContainerLookupNode>(
  nodes: ReadonlyArray<T> | null | undefined,
  systemSlot: ContainerSystemSlot | ReadonlyArray<ContainerSystemSlot> | null,
  organizationId?: string | null | undefined,
  rootContainerId?: string | null | undefined,
): T | null {
  if (!systemSlot || !nodes) return null;
  const slots = typeof systemSlot === "string" ? [systemSlot] : systemSlot;
  // Prefer remote/synced nodes across candidate slots so an offline local-only
  // legacy container never shadows a synced container on the current slot.
  for (const excludeLocalOnly of [true, false]) {
    for (const candidateSlot of slots) {
      const found = findExplorerSystemNodeForSingleSlot(
        nodes,
        candidateSlot,
        organizationId,
        rootContainerId,
        excludeLocalOnly,
      );
      if (found) return found;
    }
  }
  return null;
}

export function findUserSystemContainerNode<
  T extends SystemContainerLookupNode,
>(
  nodes: ReadonlyArray<T> | null | undefined,
  systemContainer: UserSystemContainer | null,
  organizationId?: string | null | undefined,
  rootContainerId?: string | null | undefined,
  options?: { readonly allowLegacyPersonalContacts?: boolean | undefined },
): T | null {
  if (!systemContainer || !nodes) return null;
  const legacy =
    systemContainer.kind === "contacts" &&
    !systemContainer.legacySystemSlots?.length &&
    options?.allowLegacyPersonalContacts
      ? findLegacyPersonalContactsNode(
          nodes,
          systemContainer.systemSlot,
          organizationId,
          rootContainerId,
        )
      : null;
  if (legacy && legacy.syncState?.status !== "local-only") return legacy;
  return (
    findExplorerSystemNode(
      nodes,
      allUserSystemContainerSlots(systemContainer),
      organizationId,
      rootContainerId,
    ) ?? legacy
  );
}

export function resolveActiveUserSystemContainerSlot<
  T extends SystemContainerLookupNode,
>(
  nodes: ReadonlyArray<T> | null | undefined,
  systemContainer: UserSystemContainer | null,
  organizationId?: string | null | undefined,
  rootContainerId?: string | null | undefined,
  options?: { readonly allowLegacyPersonalContacts?: boolean | undefined },
): ContainerSystemSlot | null {
  if (!systemContainer) return null;
  return (
    findUserSystemContainerNode(
      nodes,
      systemContainer,
      organizationId,
      rootContainerId,
      options,
    )?.systemSlot ?? systemContainer.systemSlot
  );
}

export function getExplorerSystemContainerId<
  T extends SystemContainerLookupNode,
>(
  nodes: ReadonlyArray<T> | null | undefined,
  systemSlot: ContainerSystemSlot | ReadonlyArray<ContainerSystemSlot> | null,
  organizationId?: string | null | undefined,
  rootContainerId?: string | null | undefined,
): string | null {
  return (
    findExplorerSystemNode(nodes, systemSlot, organizationId, rootContainerId)
      ?.id ?? null
  );
}

// A shared delete destination must be a signed child of the organization's data root.
function findForeignOrgTrashContainerId(
  nodes: ReadonlyArray<ContainerNode> | null | undefined,
  organizationId: string,
): string | null {
  if (!nodes) return null;

  const trashSystemSlot = deriveOrganizationTrashSystemSlot(organizationId);
  const trash = nodes.find(
    (node) =>
      node.organizationId === organizationId &&
      node.systemSlot === trashSystemSlot &&
      node.parentId !== null,
  );
  if (!trash) return null;
  // Direct grants may omit the parent from Explorer. Hydration already checked
  // the signed path to the data root before persisting the Trash slot and edge.
  const parent = nodes.find((node) => node.id === trash.parentId);
  if (
    parent &&
    (parent.parentId !== null ||
      parent.systemSlot ||
      parent.organizationId !== organizationId)
  )
    return null;
  return trash.id;
}

interface ExplorerDeleteTrashResolution {
  // Whether the caller may lazily create the viewer's OWN Trash when none is
  // resolved. Only true for the viewer's own organization: a foreign org's Trash
  // is never substituted with the viewer's personal Trash (that cross-org
  // mis-homing is the bug this resolution fixes), so an absent foreign Trash must
  // abort the delete rather than fall back.
  canFallBackToOwnTrash: boolean;
  trashContainerId: string | null;
}

export function resolveExplorerDeleteTrashTarget(input: {
  containerId: string | null;
  currentOrganizationId: string | null | undefined;
  nodes: ReadonlyArray<ContainerNode> | null | undefined;
  trashSystemSlot: ContainerSystemSlot | null;
}): ExplorerDeleteTrashResolution {
  const { containerId, currentOrganizationId, nodes, trashSystemSlot } = input;
  const containerNode =
    containerId != null
      ? (nodes?.find((node) => node.id === containerId) ?? null)
      : null;

  if (
    containerNode?.organizationId &&
    containerNode.organizationId !== currentOrganizationId
  ) {
    return {
      canFallBackToOwnTrash: false,
      trashContainerId: findForeignOrgTrashContainerId(
        nodes,
        containerNode.organizationId,
      ),
    };
  }

  return {
    canFallBackToOwnTrash: true,
    trashContainerId: getExplorerSystemContainerId(
      nodes,
      trashSystemSlot,
      currentOrganizationId,
      containerNode?.parentId ?? null,
    ),
  };
}

export function canResolveExplorerTrashContainer(
  trashSystemSlot: ContainerSystemSlot | null,
): boolean {
  return trashSystemSlot !== null;
}

// Whether `containerId` is the trash root itself or any descendant of it. The
// trash system slot only ever lands on the root trash node, so a document or
// folder nested in a user-created subfolder of trash is still "in trash" even
// though its immediate container id never equals `trashContainerId`. Walking
// `parentId` up to the root (guarding against a cyclic chain) is what lets the
// purge UI treat the whole trash subtree as purgeable, not just the root.
export function isExplorerContainerUnderTrash(
  nodes: ReadonlyArray<ContainerNode> | null | undefined,
  containerId: string | null,
  trashContainerId: string | null,
): boolean {
  if (!containerId || !trashContainerId || !nodes) return false;

  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const visited = new Set<string>();
  let currentId: string | null = containerId;
  while (currentId !== null) {
    if (currentId === trashContainerId) return true;
    if (visited.has(currentId)) return false;
    visited.add(currentId);
    currentId = nodesById.get(currentId)?.parentId ?? null;
  }

  return false;
}

interface TrashLookupInput {
  currentOrganizationId: string | null | undefined;
  trashSystemSlot: ContainerSystemSlot | null;
}

// Classify each ancestor by its organization’s Trash slot.
export function isContainerUnderTrash(
  nodes: ReadonlyArray<TrashLookupNode> | null | undefined,
  containerId: string | null | undefined,
  input: TrashLookupInput,
): boolean {
  if (!nodes) return false;

  return isContainerUnderTrashByLookup(
    new Map(nodes.map((node) => [node.id, node])),
    containerId,
    input,
  );
}

// Map-taking variant of isContainerUnderTrash: a hot caller (e.g. the notes app,
// which checks on every render) memoizes the id→node lookup once and passes it in
// rather than rebuilding it on each call.
export function isContainerUnderTrashByLookup(
  nodesById: ReadonlyMap<string, TrashLookupNode> | null | undefined,
  containerId: string | null | undefined,
  input: TrashLookupInput,
): boolean {
  if (!containerId || !nodesById) {
    return false;
  }

  const visited = new Set<string>();
  let currentId: string | null = containerId;
  while (currentId !== null) {
    if (visited.has(currentId)) {
      return false;
    }
    visited.add(currentId);
    const node = nodesById.get(currentId);
    if (!node) {
      return false;
    }
    if (isTrashSystemContainerNode(node, input)) {
      return true;
    }
    currentId = node.parentId ?? null;
  }

  return false;
}

export function findTrashSystemContainerSlot(
  systemContainers: ReadonlyArray<UserSystemContainer>,
): ContainerSystemSlot | null {
  return findUserSystemContainer(systemContainers, "trash")?.systemSlot ?? null;
}

export function getExplorerVisibleSystemSlots(
  systemContainers: ReadonlyArray<UserSystemContainer>,
  extraSystemSlots: ReadonlyArray<ContainerSystemSlot> = [],
  activeSlots?: Partial<
    Record<UserSystemContainer["kind"], ContainerSystemSlot | null>
  >,
): ReadonlySet<ContainerSystemSlot> {
  if (systemContainers.length === 0) return new Set();
  const visibleSlots = new Set<ContainerSystemSlot>();
  for (const systemContainer of systemContainers) {
    const activeSlot = activeSlots?.[systemContainer.kind];
    if (activeSlot) {
      visibleSlots.add(activeSlot);
      continue;
    }
    for (const slot of allUserSystemContainerSlots(systemContainer)) {
      visibleSlots.add(slot);
    }
  }
  for (const systemSlot of extraSystemSlots) visibleSlots.add(systemSlot);
  return visibleSlots;
}

export function canProvisionExplorerSystemContainers(input: {
  isAuthenticated: boolean;
  nodes: ReadonlyArray<ContainerNode> | null | undefined;
  organizationId: string | null;
  rootContainerId: string | null;
}): boolean {
  if (!input.isAuthenticated) return true;
  if (!input.organizationId || !input.rootContainerId) return false;
  return (
    input.nodes?.some(
      (node) =>
        node.id === input.rootContainerId &&
        node.parentId === null &&
        !node.systemSlot,
    ) ?? false
  );
}
