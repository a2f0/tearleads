import { organizationRosterProfileContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import type { ContainerNode } from "../types";

/**
 * Whether a container is a system container — one tagged with a deterministic
 * `systemSlot` for a built-in role such as Contacts, Trash, organization
 * metadata, or the per-organization roster.
 */
export function isSystemContainerNode(
  node: Pick<ContainerNode, "systemSlot">,
): boolean {
  return !!node.systemSlot;
}

/** Whether a container has completed enough remote creation to be listed. */
export function isRemoteBackedContainerNode(
  node: Pick<ContainerNode, "metadataDocumentId">,
): boolean {
  return (
    typeof node.metadataDocumentId === "string" &&
    node.metadataDocumentId.length > 0
  );
}

/**
 * Whether the server's container-document listing serves documents held in
 * this container for this device's effective access level.
 *
 * The server serves bound roster profiles only when the caller holds `admin`
 * access on the organization's `Roster Profiles` container. A non-admin who
 * inherited `read` or `write` from the organization root always receives an
 * empty listing for those profiles, so listing coverage must not vouch for
 * them and reconciliation should not list that lane until access reaches
 * `admin`.
 */
function listsHeldDocuments(
  node: Pick<
    ContainerNode,
    "effectiveAccessLevel" | "organizationId" | "systemSlot"
  >,
): boolean {
  return (
    !node.systemSlot ||
    !node.organizationId ||
    node.systemSlot !==
      organizationRosterProfileContainerSystemSlot(node.organizationId) ||
    node.effectiveAccessLevel === "admin"
  );
}

/**
 * Whether generic document reconciliation may safely list this container.
 *
 * Every container joins generic reconciliation only after remote creation has
 * given it a metadata document id, and only when the server's document listing
 * actually serves the documents it holds for this device's access level. This
 * keeps local-first roots and children out of an HTTP lane that cannot exist
 * yet, keeps non-admin `Roster Profiles` readers from treating withheld empty
 * listings as coverage, and still lets another device rematerialize Contacts,
 * Trash, and admin roster profiles.
 */
export function isReconcilableContainerNode(
  node: Pick<
    ContainerNode,
    | "effectiveAccessLevel"
    | "metadataDocumentId"
    | "organizationId"
    | "systemSlot"
  >,
  homeOrganizationId: string | null,
): boolean {
  // Document discovery is an HTTP read against the remote container id. A
  // local-first container has no such lane until its metadata create has
  // committed; attempting to list it can only produce a 404. This applies to
  // the pre-auth local root just as much as to a local system container.
  if (!isRemoteBackedContainerNode(node)) {
    return false;
  }

  if (!listsHeldDocuments(node)) {
    return false;
  }

  if (!isSystemContainerNode(node)) {
    return true;
  }

  return (
    homeOrganizationId !== null &&
    (node.organizationId === homeOrganizationId ||
      isForeignSystemContainerNode(node, homeOrganizationId))
  );
}

/**
 * Whether a root-lane discovery hint should re-list this container's documents.
 *
 * The server's root discovery lane can return directly granted non-root
 * containers, so every remote-backed regular container remains eligible
 * regardless of its parent. Membership-visible foreign system containers
 * remain eligible for catch-up. Own system children are excluded here because
 * cold/auth backfill and explicit full refresh already reconcile them; sweeping
 * them on every Explorer-open or shared-root hint creates redundant work.
 */
export function isAutomaticRootCatchupContainerNode(
  node: Pick<
    ContainerNode,
    | "effectiveAccessLevel"
    | "metadataDocumentId"
    | "organizationId"
    | "systemSlot"
  >,
  homeOrganizationId: string | null,
): boolean {
  return (
    isRemoteBackedContainerNode(node) &&
    (!isSystemContainerNode(node) ||
      isForeignSystemContainerNode(node, homeOrganizationId))
  );
}

/**
 * Whether a system container belongs to a foreign organization whose contents
 * are visible through membership-level access.
 *
 * Event routing uses this classification for foreign system content whose
 * already-known document updates must still force discovery. It is not the
 * generic sweep predicate: remote-backed own system containers also reconcile
 * via {@link isReconcilableContainerNode}. A foreign system container is one
 * that is:
 *
 *  - a different org's (`organizationId !== homeOrganizationId`). Own system
 *    containers are outside this foreign-system classification, while a
 *    container mid-creation has an empty organization id that matches nothing
 *    (as does a null/unhydrated home org).
 *  - granted at a *membership* level — `read` (Members group) or `admin`
 *    (Admins group). A plain `write` share of a folder does not make the sharee
 *    a member, so it does not opt that folder into automatic root catch-up.
 */
export function isForeignSystemContainerNode(
  node: Pick<
    ContainerNode,
    "systemSlot" | "organizationId" | "effectiveAccessLevel"
  >,
  homeOrganizationId: string | null,
): boolean {
  return (
    isSystemContainerNode(node) &&
    homeOrganizationId !== null &&
    !!node.organizationId &&
    node.organizationId !== homeOrganizationId &&
    (node.effectiveAccessLevel === "read" ||
      node.effectiveAccessLevel === "admin")
  );
}
