import type { RosterProfileNames } from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import type {
  ContainerNode,
  OrganizationDirectoryUser,
  Organizations,
} from "@tearleads/client-sdk";
import type { createEngineOrgManagerActions } from "@tearleads/client-sdk/engine-workflows";
import { useCallback } from "react";
import type { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import {
  ensureEngineOrganizationProfileDocument,
  ensureEngineRosterProfileDocument,
} from "./engineOrgProfileDocuments";
import type { OrgManagerOperationScope } from "./orgManagerOperationScope";

// The operation scope captured now, or null when none is active.
function activeOperationScope(
  captureOperationScope: () => OrgManagerOperationScope | null,
  isOperationScopeActive: (scope: OrgManagerOperationScope) => boolean,
): OrgManagerOperationScope | null {
  const operationScope = captureOperationScope();
  return operationScope && isOperationScopeActive(operationScope)
    ? operationScope
    : null;
}

function useEnsureRosterProfileDocument(input: {
  readonly apiBaseUrl: string;
  readonly captureOperationScope: () => OrgManagerOperationScope | null;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly ensureRosterProfileContainer: () => Promise<ContainerNode | null>;
  readonly isOperationScopeActive: (scope: OrgManagerOperationScope) => boolean;
  readonly updateRosterEntry: Organizations["updateRosterEntry"];
}): (
  user: OrganizationDirectoryUser,
  names?: RosterProfileNames | undefined,
) => Promise<OrganizationDirectoryUser | null> {
  const tearleads = useTearleads();
  const runtime = useTearleadsRuntime();
  const {
    apiBaseUrl,
    captureOperationScope,
    engineClient,
    ensureRosterProfileContainer,
    isOperationScopeActive,
    updateRosterEntry,
  } = input;
  return useCallback(
    async (user: OrganizationDirectoryUser, names?: RosterProfileNames) => {
      if (user.profileDocumentId) {
        return user;
      }
      const operationScope = activeOperationScope(
        captureOperationScope,
        isOperationScopeActive,
      );
      if (!operationScope || !engineClient) {
        return null;
      }
      return ensureEngineRosterProfileDocument({
        apiBaseUrl,
        client: engineClient,
        ensureRosterProfileContainer,
        infraOverlay: runtime.infra,
        names,
        organizationId: operationScope.organizationId,
        scopeActive: () => isOperationScopeActive(operationScope),
        selfUserId: operationScope.userId,
        tearleads,
        updateRosterEntry,
        user,
      });
    },
    [
      apiBaseUrl,
      captureOperationScope,
      engineClient,
      ensureRosterProfileContainer,
      isOperationScopeActive,
      runtime.infra,
      tearleads,
      updateRosterEntry,
    ],
  );
}

function useEnsureOrganizationProfileDocument(input: {
  readonly apiBaseUrl: string;
  readonly captureOperationScope: () => OrgManagerOperationScope | null;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly ensureOrganizationMetadataContainer: () => Promise<ContainerNode | null>;
  readonly isOperationScopeActive: (scope: OrgManagerOperationScope) => boolean;
  readonly updateProfile: Organizations["updateProfile"];
}): (profileDocumentId: string | null) => Promise<string | null> {
  const tearleads = useTearleads();
  const runtime = useTearleadsRuntime();
  const {
    apiBaseUrl,
    captureOperationScope,
    engineClient,
    ensureOrganizationMetadataContainer,
    isOperationScopeActive,
    updateProfile,
  } = input;
  return useCallback(
    async (profileDocumentId: string | null) => {
      if (profileDocumentId) {
        return profileDocumentId;
      }
      const operationScope = activeOperationScope(
        captureOperationScope,
        isOperationScopeActive,
      );
      if (!operationScope || !engineClient) {
        return null;
      }
      return ensureEngineOrganizationProfileDocument({
        apiBaseUrl,
        client: engineClient,
        ensureOrganizationMetadataContainer,
        infraOverlay: runtime.infra,
        organizationId: operationScope.organizationId,
        profileDocumentId,
        scopeActive: () => isOperationScopeActive(operationScope),
        tearleads,
        updateProfile,
      });
    },
    [
      apiBaseUrl,
      captureOperationScope,
      engineClient,
      ensureOrganizationMetadataContainer,
      isOperationScopeActive,
      runtime.infra,
      tearleads,
      updateProfile,
    ],
  );
}

export function useOrgManagerProfileDocuments(input: {
  readonly apiBaseUrl: string;
  readonly captureOperationScope: () => OrgManagerOperationScope | null;
  readonly engineActions: ReturnType<
    typeof createEngineOrgManagerActions
  > | null;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly ensureOrganizationMetadataContainer: () => Promise<ContainerNode | null>;
  readonly ensureRosterProfileContainer: () => Promise<ContainerNode | null>;
  readonly isOperationScopeActive: (scope: OrgManagerOperationScope) => boolean;
  readonly organizations: Organizations;
}) {
  const {
    apiBaseUrl,
    captureOperationScope,
    engineActions,
    engineClient,
    ensureOrganizationMetadataContainer,
    ensureRosterProfileContainer,
    isOperationScopeActive,
    organizations,
  } = input;
  const updateRosterEntry = useCallback<Organizations["updateRosterEntry"]>(
    (userId, profileDocumentId) =>
      engineActions
        ? engineActions.updateRosterEntry(userId, profileDocumentId)
        : organizations.updateRosterEntry(userId, profileDocumentId),
    [engineActions, organizations],
  );
  const ensureRosterProfileDocument = useEnsureRosterProfileDocument({
    apiBaseUrl,
    captureOperationScope,
    engineClient,
    ensureRosterProfileContainer,
    isOperationScopeActive,
    updateRosterEntry,
  });
  const updateProfile = useCallback<Organizations["updateProfile"]>(
    (profileDocumentId) =>
      engineActions
        ? engineActions.updateProfile(profileDocumentId)
        : organizations.updateProfile(profileDocumentId),
    [engineActions, organizations],
  );
  const ensureOrganizationProfileDocument =
    useEnsureOrganizationProfileDocument({
      apiBaseUrl,
      captureOperationScope,
      engineClient,
      ensureOrganizationMetadataContainer,
      isOperationScopeActive,
      updateProfile,
    });
  return {
    ensureOrganizationProfileDocument,
    ensureRosterProfileDocument,
  };
}
