import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";

interface OrganizationSystemContainerInput {
  readonly independentRoot: boolean;
  readonly organizationId: string;
  readonly systemSlot: ContainerSystemSlot;
}

/** The organization's system container in `systemSlot` this device holds. */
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
          (input.independentRoot
            ? node.parentId === null
            : node.parentId !== null),
      ) ?? null
  );
}

/** The organization's system container in `systemSlot`, created when absent. */
export async function ensureOrganizationSystemContainer(
  input: OrganizationSystemContainerInput & {
    readonly containerStore: Pick<
      ContainerContentsStore,
      "ensureSystemContainer" | "getSnapshot"
    >;
    readonly name: string;
  },
): Promise<ContainerNode | null> {
  return (
    findOrganizationSystemContainer(input) ??
    (await input.containerStore.ensureSystemContainer(
      input.systemSlot,
      input.name,
    ))
  );
}
