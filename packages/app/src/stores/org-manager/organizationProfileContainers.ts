import { findOrganizationSystemContainer } from "@tearleads/app-domain/stores/org-manager/rosterProfile";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
} from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { useCallback, useMemo } from "react";
import type { OrgManagerOperationScope } from "./orgManagerOperationScope";

interface OrganizationProfileContainersInput {
  readonly captureOperationScope: () => OrgManagerOperationScope | null;
  readonly containerContentsStore: ContainerContentsStore;
  readonly isOperationScopeActive: (scope: OrgManagerOperationScope) => boolean;
}

/**
 * The two system containers the org-manager profile editors write into.
 *
 * Both are independent organization roots (`parentId === null`) provisioned
 * server-side with `Admins: admin` and `Members: read`: `Organization Metadata`
 * holds the encrypted `organization_profile` document, and `Roster Profiles`
 * holds the encrypted per-member contact profiles so every organization member
 * can resolve peer display names locally without admin privileges.
 *
 * Lookups never create a local child fallback (which `verify.rs` rejects for
 * reserved root slots); when a root is not yet listed locally, returning `null`
 * lets callers wait for discovery via their container-retry path.
 */
export function useOrganizationProfileContainers(
  input: OrganizationProfileContainersInput,
): {
  ensureOrganizationMetadataContainer: () => Promise<ContainerNode | null>;
  ensureRosterProfileContainer: () => Promise<ContainerNode | null>;
  findRosterProfileContainer: () => Promise<ContainerNode | null>;
  subscribeToContainers: (listener: () => void) => () => void;
} {
  const {
    captureOperationScope,
    containerContentsStore,
    isOperationScopeActive,
  } = input;
  const findSystemRootContainer = useCallback(
    async (
      deriveSystemSlot: (input: {
        readonly organizationId: string;
      }) => Promise<ContainerSystemSlot>,
    ) => {
      const operationScope = captureOperationScope();
      if (!operationScope || !isOperationScopeActive(operationScope)) {
        return null;
      }

      const systemSlot = await deriveSystemSlot({
        organizationId: operationScope.organizationId,
      });
      if (!isOperationScopeActive(operationScope)) {
        return null;
      }
      return findOrganizationSystemContainer({
        containerStore: containerContentsStore,
        organizationId: operationScope.organizationId,
        systemSlot,
      });
    },
    [captureOperationScope, containerContentsStore, isOperationScopeActive],
  );

  const findRosterProfileContainer = useCallback(
    () =>
      findSystemRootContainer(
        deriveOrganizationRosterProfileContainerSystemSlot,
      ),
    [findSystemRootContainer],
  );
  const ensureRosterProfileContainer = findRosterProfileContainer;
  const ensureOrganizationMetadataContainer = useCallback(
    () =>
      findSystemRootContainer(deriveOrganizationMetadataContainerSystemSlot),
    [findSystemRootContainer],
  );

  const subscribeToContainers = useCallback(
    (listener: () => void) => containerContentsStore.subscribe(listener),
    [containerContentsStore],
  );

  return useMemo(
    () => ({
      ensureOrganizationMetadataContainer,
      ensureRosterProfileContainer,
      findRosterProfileContainer,
      subscribeToContainers,
    }),
    [
      ensureOrganizationMetadataContainer,
      ensureRosterProfileContainer,
      findRosterProfileContainer,
      subscribeToContainers,
    ],
  );
}
