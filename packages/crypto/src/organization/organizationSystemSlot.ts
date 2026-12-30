import {
  type ContainerSystemSlot,
  formatContainerSystemSlot,
  ORGANIZATION_TRASH_SLOT_NAMESPACE,
} from "@tearleads/validators/containerSystemSlot";
import { sha256 } from "../primitives/hashClient";

const TEXT_ENCODER = new TextEncoder();

export function deriveOrganizationSystemSlot(input: {
  readonly namespace: string;
  readonly organizationId: string;
}): ContainerSystemSlot {
  const label = JSON.stringify({
    namespace: input.namespace,
    organizationId: input.organizationId,
    version: 1,
  });
  return formatContainerSystemSlot(sha256(TEXT_ENCODER.encode(label)));
}

export function deriveOrganizationTrashSystemSlot(
  organizationId: string,
): ContainerSystemSlot {
  return deriveOrganizationSystemSlot({
    namespace: ORGANIZATION_TRASH_SLOT_NAMESPACE,
    organizationId,
  });
}

/**
 * The slot of an organization's roster profile container (an independent root
 * granted `Admins: admin` and `Members: read`, mirroring `Organization Metadata`).
 */
export function organizationRosterProfileContainerSystemSlot(
  organizationId: string,
): ContainerSystemSlot {
  return deriveOrganizationSystemSlot({
    namespace: "tearleads.organization-roster-profiles",
    organizationId,
  });
}

export async function deriveOrganizationRosterProfileContainerSystemSlot(input: {
  readonly organizationId: string;
}): Promise<ContainerSystemSlot> {
  return organizationRosterProfileContainerSystemSlot(input.organizationId);
}

export async function deriveOrganizationMetadataContainerSystemSlot(input: {
  readonly organizationId: string;
}): Promise<ContainerSystemSlot> {
  return deriveOrganizationSystemSlot({
    namespace: "tearleads.organization-metadata",
    organizationId: input.organizationId,
  });
}
