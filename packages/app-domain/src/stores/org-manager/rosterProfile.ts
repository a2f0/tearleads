import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";

interface OrganizationSystemContainerInput {
  readonly organizationId: string;
  readonly systemSlot: ContainerSystemSlot;
}

/**
 * The organization's independent-root system container (`parentId === null`)
 * in `systemSlot` this device holds. Both `Organization Metadata` and
 * `Roster Profiles` are provisioned server-side as independent roots and must
 * never be created locally as children of the active root.
 */
export function findOrganizationSystemContainer(
  input: OrganizationSystemContainerInput & {
    readonly containerStore: Pick<ContainerContentsStore, "getSnapshot">;
  },
): ContainerNode | null {
  return (
    input.containerStore
      .getSnapshot()
      .nodes.find(
        (node) =>
          node.systemSlot === input.systemSlot &&
          node.organizationId === input.organizationId &&
          node.parentId === null,
      ) ?? null
  );
}
