import {
  findTrashSystemContainerSlot,
  getExplorerVisibleSystemSlots,
  resolveActiveUserSystemContainerSlot,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  type BuiltInSystemContainer,
  deriveBuiltInSystemContainers,
  findUserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type { ContainerNode } from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useMemo } from "react";
import { useUserSystemContainers } from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { useAsyncDerivedState } from "../../utils/useAsyncDerivedState";

interface ExplorerSystemProvisioning {
  builtInSystemContainers: ReadonlyArray<BuiltInSystemContainer>;
  contactsSystemSlot: ContainerSystemSlot | null;
  trashSystemSlot: ContainerSystemSlot | null;
  visibleSystemSlots: ReadonlySet<ContainerSystemSlot>;
}

const EMPTY_BUILT_IN_SYSTEM_CONTAINERS: ReadonlyArray<BuiltInSystemContainer> =
  [];

const getEmptyBuiltInSystemContainers = () => EMPTY_BUILT_IN_SYSTEM_CONTAINERS;

const deriveOrganizationBuiltInSystemContainers = (organizationId: string) =>
  deriveBuiltInSystemContainers({ organizationId });

function useBuiltInSystemContainers(input: {
  enabled: boolean;
  logError: (message: string | Error, cause?: unknown) => void;
  organizationId: string | null;
}): ReadonlyArray<BuiltInSystemContainer> {
  return useAsyncDerivedState({
    createEmptyValue: getEmptyBuiltInSystemContainers,
    derive: deriveOrganizationBuiltInSystemContainers,
    errorMessage: "Failed to derive built-in explorer system slots",
    logError: input.logError,
    source: input.enabled ? input.organizationId : null,
  });
}

/**
 * Derive the explorer's system-container slots for visibility and rules.
 * Actual system container creation is owned by the runtime-level system
 * bootstrapper so mini-apps do not race each other.
 */
export function useExplorerSystemProvisioning(input: {
  isPersonalOrganization?: boolean | undefined;
  nodes?: ReadonlyArray<ContainerNode> | null | undefined;
  organizationId: string | null;
  rootContainerId?: string | null | undefined;
  showBuiltInSystemContainers: boolean;
  logError: (message: string | Error, cause?: unknown) => void;
}): ExplorerSystemProvisioning {
  const systemContainers = useUserSystemContainers();
  const builtInSystemContainers = useBuiltInSystemContainers({
    enabled: input.showBuiltInSystemContainers,
    logError: input.logError,
    organizationId: input.organizationId,
  });
  const trashSystemSlot = findTrashSystemContainerSlot(systemContainers);
  const contactsSystemContainer = findUserSystemContainer(
    systemContainers,
    "contacts",
  );
  const contactsSystemSlot = resolveActiveUserSystemContainerSlot(
    input.nodes,
    contactsSystemContainer,
    input.organizationId,
    input.rootContainerId,
    { allowLegacyPersonalContacts: input.isPersonalOrganization },
  );
  const visibleSystemSlots = useMemo(
    () =>
      getExplorerVisibleSystemSlots(
        systemContainers,
        builtInSystemContainers.map(
          (builtInSystemContainer) => builtInSystemContainer.systemSlot,
        ),
        contactsSystemSlot ? { contacts: contactsSystemSlot } : undefined,
      ),
    [builtInSystemContainers, contactsSystemSlot, systemContainers],
  );

  return useMemo(
    () => ({
      builtInSystemContainers,
      contactsSystemSlot,
      trashSystemSlot,
      visibleSystemSlots,
    }),
    [
      builtInSystemContainers,
      contactsSystemSlot,
      trashSystemSlot,
      visibleSystemSlots,
    ],
  );
}
