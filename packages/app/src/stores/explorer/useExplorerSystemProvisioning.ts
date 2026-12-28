import {
  findTrashSystemContainerSlot,
  getExplorerVisibleSystemSlots,
  resolveActiveUserSystemContainerSlot,
} from "@tearleads/app-domain/stores/explorer/ExplorerSystemContainers";
import {
  type BuiltInSystemContainer,
  deriveBuiltInSystemContainers,
  findUserSystemContainer,
  type UserSystemContainer,
} from "@tearleads/app-domain/stores/systemContainers";
import type { ContainerNode } from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useMemo } from "react";
import {
  useOptionalUserSystemContainers,
  useUserSystemContainers,
} from "../../providers/system-bootstrap/UserSystemContainersProvider";
import { useAsyncDerivedState } from "../../utils/useAsyncDerivedState";

interface ExplorerSystemProvisioningInput {
  isPersonalOrganization?: boolean | undefined;
  nodes?: ReadonlyArray<ContainerNode> | null | undefined;
  organizationId: string | null;
  rootContainerId?: string | null | undefined;
  showBuiltInSystemContainers: boolean;
  logError: (message: string | Error, cause?: unknown) => void;
}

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

export function isPersonalOrganizationAuth(
  auth:
    | {
        readonly defaultOrganizationId?: string | null | undefined;
        readonly isAuthenticated: boolean;
        readonly organizationId: string | null;
      }
    | null
    | undefined,
): boolean {
  return auth?.isAuthenticated
    ? auth.organizationId !== null &&
        auth.organizationId === auth.defaultOrganizationId
    : true;
}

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

function useDerivedExplorerSystemProvisioning(
  input: ExplorerSystemProvisioningInput,
  systemContainers: ReadonlyArray<UserSystemContainer>,
): ExplorerSystemProvisioning {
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

/**
 * Derive the explorer's system-container slots for visibility and rules.
 * Actual system container creation is owned by the runtime-level system
 * bootstrapper so mini-apps do not race each other.
 */
export function useExplorerSystemProvisioning(
  input: ExplorerSystemProvisioningInput,
): ExplorerSystemProvisioning {
  return useDerivedExplorerSystemProvisioning(input, useUserSystemContainers());
}

/**
 * Like {@link useExplorerSystemProvisioning}, but tolerates callers rendered
 * outside `UserSystemContainersProvider` (such as isolated unit tests).
 */
export function useOptionalExplorerSystemProvisioning(
  input: ExplorerSystemProvisioningInput,
): ExplorerSystemProvisioning {
  return useDerivedExplorerSystemProvisioning(
    input,
    useOptionalUserSystemContainers(),
  );
}
