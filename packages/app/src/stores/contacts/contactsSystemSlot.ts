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
  if (
    input.projectionOrganizationId &&
    input.activeOrganizationId === input.projectionOrganizationId &&
    input.activeRootContainerId
  ) {
    return input.activeRootContainerId;
  }

  const projectedRoot = input.nodes.find(
    (node) =>
      node.parentId === null &&
      !node.systemSlot &&
      node.organizationId === input.projectionOrganizationId,
  );
  return projectedRoot?.id ?? null;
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

export interface ResolvedContactsContainer {
  readonly canWrite: boolean;
  readonly id: string | null;
  readonly organizationId: string | null;
  readonly rootContainerId: string | null;
}

/**
 * Holds the displayed Contacts container read-only while a fresh sign-in waits
 * for the engine to verify the account root and fold the device's local root
 * into it. Keeps the offline Contacts list from emptying for a frame during
 * sign-in while preventing writes until the target root resolves.
 */
export function useContactsContainerHeldWhileTransitioning(input: {
  readonly container: ResolvedContactsContainer;
  readonly holding: boolean;
  readonly identity: string | null;
  readonly nodes: ReadonlyArray<Pick<ContainerNode, "id">>;
}): ResolvedContactsContainer {
  const heldRef = useRef<{
    readonly container: ResolvedContactsContainer;
    readonly identity: string;
  } | null>(null);
  const { container, holding, identity, nodes } = input;
  useEffect(() => {
    if (holding) {
      if (heldRef.current?.identity !== identity) heldRef.current = null;
      return;
    }
    heldRef.current =
      identity && container.id && container.rootContainerId
        ? { container, identity }
        : null;
  }, [container, holding, identity]);
  if (!holding) return container;
  const held = heldRef.current;
  if (
    held &&
    held.identity === identity &&
    held.container.id !== null &&
    held.container.rootContainerId !== null &&
    nodes.some((node) => node.id === held.container.id) &&
    nodes.some((node) => node.id === held.container.rootContainerId)
  ) {
    return { ...held.container, canWrite: false };
  }
  return container;
}
