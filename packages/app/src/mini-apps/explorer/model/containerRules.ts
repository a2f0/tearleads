import { isContainerUnderTrash } from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  type BuiltInSystemContainer,
  CONTACTS_CONTAINER_NAME,
  getUserSystemContainerRulesByKind,
  isTrashSystemContainerNode,
  isUnderForeignSharedRoot,
  type UserSystemContainerRules,
} from "@tearleads/app-domain/stores/systemContainers";
import {
  type ContainerNode,
  DEFAULT_DOCUMENT_KIND,
  type DocumentSummary,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { CurrentSelfContactIdentity } from "../../../stores/contacts/currentSelfContactIdentity";
import {
  matchesSelfContactIdentity,
  type SelfContactIdentityView,
  selfContactIdentityAdmission,
} from "../../../stores/contacts/currentSelfContactIdentityState";

// Explorer applies rules by signed slot. Shared Contacts uses its display name.
export interface ExplorerContainerRulesContext {
  contactsContainerId: string | null;
  contactsSystemSlot: ContainerSystemSlot | null;
  currentOrganizationId: string | null;
  selfContactIdentity: SelfContactIdentityView;
  trashSystemSlot: ContainerSystemSlot | null;
  rulesBySystemSlot: ReadonlyMap<ContainerSystemSlot, UserSystemContainerRules>;
}

interface ExplorerContainerRulesInput {
  // The org-scoped system containers the feature flag can reveal (Roster
  // Profiles, Organization Metadata). Empty while they stay hidden, in which
  // case their slots carry no rules — nothing can reach a container the tree
  // does not show.
  builtInSystemContainers?: ReadonlyArray<BuiltInSystemContainer> | undefined;
  contactsContainerId: string | null;
  contactsSystemSlot: ContainerSystemSlot | null;
  currentOrganizationId: string | null;
  selfContactIdentity: SelfContactIdentityView;
  trashSystemSlot: ContainerSystemSlot | null;
}

// Build the rules context from the explorer's already-derived system slots. The
// rule values themselves come from the system container configuration, so a
// flag flipped off there disables the corresponding rule everywhere.
export function createExplorerContainerRulesContext(
  input: ExplorerContainerRulesInput,
): ExplorerContainerRulesContext {
  const rulesBySystemSlot = new Map<
    ContainerSystemSlot,
    UserSystemContainerRules
  >();
  const contactsRules = getUserSystemContainerRulesByKind("contacts");
  if (input.contactsSystemSlot && contactsRules) {
    rulesBySystemSlot.set(input.contactsSystemSlot, contactsRules);
  }

  // Built-in containers carry their own rules rather than a kind-keyed lookup,
  // because their slots are derived per organization instead of per user.
  for (const builtInSystemContainer of input.builtInSystemContainers ?? []) {
    rulesBySystemSlot.set(
      builtInSystemContainer.systemSlot,
      builtInSystemContainer.rules,
    );
  }

  return {
    contactsContainerId: input.contactsContainerId,
    contactsSystemSlot: input.contactsSystemSlot,
    currentOrganizationId: input.currentOrganizationId,
    selfContactIdentity: input.selfContactIdentity,
    trashSystemSlot: input.trashSystemSlot,
    rulesBySystemSlot,
  };
}

// Fields a container must carry for its rules to be resolvable. `name` and
// `organizationId` are only consulted for the shared-root fallback below; a
// same-org container is resolved purely by slot.
type ContainerRulesNode = Pick<
  ContainerNode,
  "effectiveAccessLevel" | "systemSlot" | "name" | "organizationId"
>;

export function canWriteContainerNode(
  container: Pick<ContainerNode, "effectiveAccessLevel"> | null | undefined,
): boolean {
  return container != null && container.effectiveAccessLevel !== "read";
}

// Whether the viewer administers the container (the strongest access level).
// Unlike canWriteContainerNode (write-or-admin), this is strictly admin, matching
// the crypto-layer gate on grant/revoke and used to gate admin-only settings such
// as the container icon picker.
export function canAdminContainerNode(
  container: Pick<ContainerNode, "effectiveAccessLevel"> | null | undefined,
): boolean {
  return container != null && container.effectiveAccessLevel === "admin";
}

// Permanent remote document purge requires admin authority on the sole linked
// container; a local-only unsynced document only requires write access locally.
export function canPurgeDocumentFromContainerNode(
  document: Pick<DocumentSummary, "containerId" | "documentId"> | undefined,
  container: Pick<ContainerNode, "effectiveAccessLevel"> | null | undefined,
): boolean {
  if (!document || document.containerId === null) return false;
  return document.documentId === null
    ? canWriteContainerNode(container)
    : canAdminContainerNode(container);
}

// Only a container admin may change the folder icon, and app-managed system
// folders (Trash, Contacts) or read-only/trashed folders keep their icons
// immutable.
export function canManageContainerIcon(
  container:
    | Pick<ContainerNode, "effectiveAccessLevel" | "systemSlot">
    | null
    | undefined,
  isReadOnly: boolean,
): boolean {
  return (
    canAdminContainerNode(container) && !container?.systemSlot && !isReadOnly
  );
}

export function canWriteDocumentSummary(
  document: Pick<DocumentSummary, "effectiveAccessLevel"> | null | undefined,
): boolean {
  return document != null && document.effectiveAccessLevel !== "read";
}

function resolveContainerRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): UserSystemContainerRules | null {
  if (!container) {
    return null;
  }

  if (isTrashSystemContainerNode(container, context))
    return getUserSystemContainerRulesByKind("trash");
  const systemSlot = container.systemSlot ?? null;
  if (systemSlot) {
    const rulesBySlot = context.rulesBySystemSlot.get(systemSlot);
    if (rulesBySlot) {
      return rulesBySlot;
    }
  }

  // Shared Contacts still uses the owner's identity-keyed slot.
  if (
    isUnderForeignSharedRoot({
      currentOrganizationId: context.currentOrganizationId,
      organizationId: container.organizationId,
    })
  ) {
    return container.name === CONTACTS_CONTAINER_NAME
      ? getUserSystemContainerRulesByKind("contacts")
      : null;
  }

  return null;
}

// A system folder carries a systemSlot even before its rules load; treat an
// unresolved system slot as restricted rather than as an ordinary user folder.
function isUnresolvedSystemContainer(
  container: ContainerRulesNode | undefined,
  rules: UserSystemContainerRules | null,
): boolean {
  return container?.systemSlot != null && rules === null;
}

export function hasContainerRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): boolean {
  return resolveContainerRules(context, container) !== null;
}

/**
 * The rules that deny an operation when raised. The others (`accepts*`,
 * `acceptedDocumentKinds`) admit when set, so reading one as a denial would
 * invert it.
 */
type ContainerProtection = Extract<
  keyof UserSystemContainerRules,
  `protect${string}`
>;

// The shared shape of every per-operation container gate: the container must be
// writable and its resolved rules (if any) must not raise the given protection.
function allowedByContainerRule(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
  flag: ContainerProtection,
): boolean {
  return (
    canWriteContainerNode(container) &&
    resolveContainerRules(context, container)?.[flag] !== true
  );
}

// Inbound writes (uploads, child containers, structured documents) fail closed
// on a system-slotted folder whose rules have not resolved yet.
function allowedByInboundSystemRule(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
  flag: ContainerProtection,
): boolean {
  if (!canWriteContainerNode(container)) {
    return false;
  }
  const rules = resolveContainerRules(context, container);
  return (
    !isUnresolvedSystemContainer(container, rules) && rules?.[flag] !== true
  );
}

export function canMoveContainerByRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): boolean {
  return (
    canAdminContainerNode(container) &&
    resolveContainerRules(context, container)?.protectFromMove !== true
  );
}

export function canRenameContainerByRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): boolean {
  return allowedByContainerRule(context, container, "protectFromRename");
}

// "Delete Forever" is offered for a user folder that has been moved into
// trash (the root or a subfolder of it). The trash folder itself is a system
// container and is excluded by the system-slot guard, leaving only the user
// folders nested under trash — which is exactly what should be purgeable. A
// non-empty folder is still purgeable (the cascade tears it down), so there
// is no has-children gate here. The menu and its confirmation dialog both ask
// this, since the folder can leave trash in between.
export function canPurgeContainerByRules(
  context: ExplorerContainerRulesContext,
  nodes: ReadonlyArray<ContainerNode>,
  container: ContainerNode | undefined,
): boolean {
  return (
    container !== undefined &&
    container.parentId !== null &&
    (container.systemSlot ?? null) === null &&
    canAdminContainerNode(container) &&
    isContainerUnderTrash(nodes, container.id, context)
  );
}

// Bulk emptying permanently purges containers and documents, which requires
// admin access on the active organization's Trash.
export function canEmptyTrashContainerByRules(
  context: ExplorerContainerRulesContext,
  container: ContainerNode | undefined,
): boolean {
  return (
    container !== undefined &&
    (!container.organizationId ||
      container.organizationId === context.currentOrganizationId) &&
    context.trashSystemSlot !== null &&
    container.systemSlot === context.trashSystemSlot &&
    canAdminContainerNode(container)
  );
}

// Files may be uploaded into a container unless it is a protected system folder
// (e.g. the Trash, which is only ever populated by deleting documents).
export function canUploadToContainerByRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): boolean {
  return allowedByInboundSystemRule(context, container, "protectFromUpload");
}

// Child containers are a structural mutation of the parent container. System
// folders that are app-managed endpoints (Contacts, Trash) opt out so their
// subtree stays reserved for app-owned content.
export function canCreateChildContainerByRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): boolean {
  return allowedByInboundSystemRule(
    context,
    container,
    "protectFromChildContainerCreation",
  );
}

// Structured-document creation is separate from uploads and moves: it creates a
// new local document directly in the target container, so system folders need
// their own gate instead of relying on accepted inbound document kinds.
export function canCreateStructuredDocumentInContainerByRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): boolean {
  return allowedByInboundSystemRule(
    context,
    container,
    "protectFromStructuredDocumentCreation",
  );
}

// Resolve a container by id from the explorer's node list and report whether it
// accepts uploads. Used to gate every import path (context menu and
// drag-and-drop) at a single chokepoint; an unknown id fails closed because its
// effective write access cannot be proven.
export function canUploadToContainerIdByRules(
  context: ExplorerContainerRulesContext,
  nodes: ReadonlyArray<Pick<ContainerNode, "id"> & ContainerRulesNode>,
  containerId: string,
): boolean {
  return canUploadToContainerByRules(
    context,
    nodes.find((node) => node.id === containerId),
  );
}

// Personal Me follows persisted document identity and all of its known local
// aliases, not mutable contact fields or a single projected Contacts row.
export function isSelfContactDocument(
  document: Pick<DocumentSummary, "id" | "documentId"> | undefined,
  identity: CurrentSelfContactIdentity | null | undefined,
): boolean {
  return Boolean(
    document && identity && matchesSelfContactIdentity(identity, document),
  );
}

// Every kind is gated: canonical Me aliases can first surface as note-shaped
// discovery shells. `absent` (no signing identity) has no Me to protect.
export function canMutateDocumentByIdentity(
  context: ExplorerContainerRulesContext,
  document: Pick<DocumentSummary, "id" | "documentId"> | undefined,
): boolean {
  return (
    document !== undefined &&
    selfContactIdentityAdmission(context.selfContactIdentity) !== null &&
    !isPinnedSelfContact(context, document)
  );
}

// A document may move out of its current container unless that container pins
// its contents (e.g. contacts must stay in the Contacts container).
export function canMoveDocumentOutByRules(
  context: ExplorerContainerRulesContext,
  currentContainer: ContainerRulesNode | undefined,
): boolean {
  return allowedByContainerRule(
    context,
    currentContainer,
    "protectContentsFromLeaving",
  );
}

function isTrashContainerByRules(
  context: ExplorerContainerRulesContext,
  container: ContainerRulesNode | undefined,
): boolean {
  return (
    resolveContainerRules(context, container) ===
    getUserSystemContainerRulesByKind("trash")
  );
}

// A document may move between two containers when the destination accepts the
// document kind and the source allows ordinary moves. Contacts pins its contents
// as a home container, but deletion is implemented as a move to Trash, so Trash
// is the one legal destination for protected contents.
export function canMoveDocumentToContainerByRules(
  context: ExplorerContainerRulesContext,
  currentContainer: ContainerRulesNode | null | undefined,
  destinationContainer: ContainerRulesNode | undefined,
  document:
    | Pick<DocumentSummary, "documentKind" | "documentId" | "id">
    | undefined,
): boolean {
  if (
    !canMutateDocumentByIdentity(context, document) ||
    !canAddDocumentToContainerByRules(context, destinationContainer, document)
  ) {
    return false;
  }

  if (currentContainer === null) {
    return true;
  }

  if (!canWriteContainerNode(currentContainer)) {
    return false;
  }

  return (
    canMoveDocumentOutByRules(context, currentContainer) ||
    isTrashContainerByRules(context, destinationContainer)
  );
}

export function canLinkDocumentOutByRules(
  context: ExplorerContainerRulesContext,
  currentContainer: ContainerRulesNode | undefined,
): boolean {
  return allowedByContainerRule(
    context,
    currentContainer,
    "protectContentsFromLinking",
  );
}

// A document may move or link into a destination container unless that
// container restricts inbound documents by kind (e.g. Contacts accepts contacts
// only). An unknown destination fails closed because its effective write access
// cannot be proven.
export function canAddDocumentToContainerByRules(
  context: ExplorerContainerRulesContext,
  destinationContainer: ContainerRulesNode | undefined,
  document: Pick<DocumentSummary, "documentKind"> | undefined,
): boolean {
  if (!canWriteContainerNode(destinationContainer)) {
    return false;
  }

  const rules = resolveContainerRules(context, destinationContainer);
  if (isUnresolvedSystemContainer(destinationContainer, rules)) {
    return false;
  }

  const acceptedDocumentKinds = rules?.acceptedDocumentKinds ?? null;
  if (acceptedDocumentKinds === null) {
    return true;
  }

  const documentKind = document?.documentKind ?? DEFAULT_DOCUMENT_KIND;
  return acceptedDocumentKinds.includes(documentKind);
}

// A document may LINK into a destination only if it could also move there AND the
// destination accepts inbound links. This is stricter than
// canAddDocumentToContainerByRules (which the move path uses): a move-only system
// folder such as Trash accepts moves — deleting a document moves it there — but
// rejects links, so it must be filtered out of the link-target dropdown. Keeping
// the kind/write check in canAddDocumentToContainerByRules means link and move
// stay in sync on everything except this inbound-link gate.
export function canLinkDocumentIntoContainerByRules(
  context: ExplorerContainerRulesContext,
  destinationContainer: ContainerRulesNode | undefined,
  document: Pick<DocumentSummary, "documentKind"> | undefined,
): boolean {
  if (
    !canAddDocumentToContainerByRules(context, destinationContainer, document)
  ) {
    return false;
  }

  return (
    resolveContainerRules(context, destinationContainer)
      ?.protectFromInboundLinks !== true
  );
}

// The viewer's own self ("You") contact is pinned when the Contacts container's
// rules say so: it may be linked into and unlinked from other containers, but
// never deleted, moved, or purged. The guard follows the contact by identity,
// not by which container it happens to be viewed from — a document surfaces
// under each container it is linked into carrying that container's id, so a
// container-scoped check would miss the linked view. Delete, move, and purge
// gates all consult this one predicate because they are equivalent destructive
// routes: "delete" is a move to Trash, and a move into Trash re-enables purge,
// so guarding only delete would leave the self contact destroyable via Move.
export function isPinnedSelfContact(
  context: ExplorerContainerRulesContext,
  document: Pick<DocumentSummary, "id" | "documentId"> | undefined,
): boolean {
  const identity = context.selfContactIdentity;
  if (
    identity.status !== "ready" ||
    !isSelfContactDocument(document, identity.identity)
  ) {
    return false;
  }
  // Identity can resolve before the Contacts container/slot is discovered.
  // Its configured protection must not disappear during that loading window.
  const contactsRules = context.contactsSystemSlot
    ? context.rulesBySystemSlot.get(context.contactsSystemSlot)
    : getUserSystemContainerRulesByKind("contacts");
  return contactsRules?.protectSelfDocumentFromDelete === true;
}
