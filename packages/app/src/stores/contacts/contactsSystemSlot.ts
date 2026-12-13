import type { ContainerNode } from "@tearleads/client-sdk";
import { useEffect, useRef } from "react";

type ContactsSystemSlot = NonNullable<ContainerNode["systemSlot"]>;

type ContactsContainerLookupNode = Pick<
  ContainerNode,
  "id" | "organizationId" | "parentId" | "systemSlot"
>;

export function resolveContactsProjectionRootContainerId(input: {
  activeOrganizationId: string | null | undefined;
  activeRootContainerId: string | null | undefined;
  nodes: ReadonlyArray<ContactsContainerLookupNode>;
  projectionOrganizationId: string | null | undefined;
}): string | null {
  const projectedRoot = input.nodes.find(
    (node) =>
      node.parentId === null &&
      !node.systemSlot &&
      node.organizationId === input.projectionOrganizationId,
  );
  if (projectedRoot) {
    return projectedRoot.id;
  }

  return input.projectionOrganizationId &&
    input.activeOrganizationId === input.projectionOrganizationId
    ? (input.activeRootContainerId ?? null)
    : null;
}

/**
 * The Contacts slot to show a folder by. The slot definitions are derived
 * again whenever the session's organization or keys change, and there are
 * none while that runs: at a first sign-in, twice within moments. The folder
 * on screen is the same one throughout, so the slot last found for this
 * identity stands until the new definitions arrive. Without it the Contacts
 * list empties and fills again each time.
 *
 * For showing only. Nothing may be created or uploaded on a held slot: the
 * definitions it came from are the ones being replaced.
 */
export function useContactsSlotHeldWhileDeriving(input: {
  /** The slot definitions are being derived, so `systemSlot` is null. */
  readonly deriving: boolean;
  readonly identity: string | null;
  readonly systemSlot: ContactsSystemSlot | null;
}): ContactsSystemSlot | null {
  const heldRef = useRef<{
    readonly identity: string;
    readonly systemSlot: ContactsSystemSlot;
  } | null>(null);
  const { deriving, identity, systemSlot } = input;
  // After each render: what the definitions say is what the next derivation
  // holds, and a derivation for another identity holds nothing, then or later.
  useEffect(() => {
    if (deriving) {
      if (heldRef.current?.identity !== identity) heldRef.current = null;
      return;
    }
    heldRef.current = identity && systemSlot ? { identity, systemSlot } : null;
  }, [deriving, identity, systemSlot]);
  if (!deriving) return systemSlot;
  const held = heldRef.current;
  return held && held.identity === identity ? held.systemSlot : systemSlot;
}
