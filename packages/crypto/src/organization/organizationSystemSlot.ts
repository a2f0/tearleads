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
 * The slot of an organization's roster profile container (kept under the
 * organization root with no direct grants other than the Admins group at
 * admin; its document listing serves bound roster profiles only to callers
 * with container `admin` access).
 */
export function organizationRosterProfileContainerSystemSlot(
  organizationId: string,
): ContainerSystemSlot {
  return deriveOrganizationSystemSlot({
    namespace: "tearleads.organization-roster-profiles",
    organizationId,
  });
}

/**
 * Whether a container's document listing serves the documents held inside it
 * for a caller with `effectiveAccessLevel`.
 *
 * Bound roster profiles live in an organization's `Roster Profiles` container
 * and are served only when the caller holds container `admin` access; `read`
 * and `write` callers receive an empty listing for those profiles.
 */
export function listsContainerHeldDocuments(input: {
  readonly effectiveAccessLevel?: string | null | undefined;
  readonly organizationId?: string | null | undefined;
  readonly systemSlot?: string | null | undefined;
}): boolean {
  return (
    !input.systemSlot ||
    !input.organizationId ||
    input.systemSlot !==
      organizationRosterProfileContainerSystemSlot(input.organizationId) ||
    input.effectiveAccessLevel === "admin"
  );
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
