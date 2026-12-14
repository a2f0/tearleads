import { captureDocumentsAuthority } from "@tearleads/app-domain/stores/documents/documentsAuthority";
import {
  createOrganizationProfileDocument,
  type RosterProfileNames,
} from "@tearleads/app-domain/stores/org-manager/profileDocuments";
import { ensureRosterProfileForUser } from "@tearleads/app-domain/stores/org-manager/rosterProfile";
import type {
  ContainerNode,
  OrganizationDirectoryUser,
  Organizations,
  Tearleads,
} from "@tearleads/client-sdk";
import { useCallback } from "react";
import type { useIdentityEngineClient } from "../../providers/engine/useIdentityEngineClient";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../providers/sdk/TearleadsProvider";
import type { createEngineOrgManagerActions } from "./engineOrgManagerActions";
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

async function ensureSdkOrganizationProfileDocument(input: {
  readonly documents: Tearleads["documents"];
  readonly ensureOrganizationMetadataContainer: () => Promise<ContainerNode | null>;
  readonly organizationId: string;
  readonly scopeActive: () => boolean;
  readonly tearleads: Tearleads;
  readonly updateProfile: Organizations["updateProfile"];
}): Promise<string | null> {
  const {
    documents,
    ensureOrganizationMetadataContainer,
    organizationId,
    scopeActive,
    tearleads,
    updateProfile,
  } = input;
  const ensuredContainer = await ensureOrganizationMetadataContainer();
  if (!ensuredContainer?.id || !scopeActive()) {
    return null;
  }

  const authorityCurrent = captureDocumentsAuthority(tearleads);
  const stillCurrent = () => authorityCurrent() && scopeActive();
  const nextProfileDocumentId = await createOrganizationProfileDocument({
    containerId: ensuredContainer.id,
    documents,
    organizationId,
    stillCurrent,
  });
  if (!nextProfileDocumentId || !stillCurrent()) {
    return null;
  }

  const updated = await updateProfile(nextProfileDocumentId);
  return updated?.profileDocumentId ?? null;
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
      if (!operationScope) {
        return null;
      }
      if (engineClient) {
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
      }
      return ensureRosterProfileForUser({
        tearleads,
        user,
        names,
        organizationId: operationScope.organizationId,
        selfUserId: operationScope.userId,
        ensureRosterProfileContainer,
        scopeActive: () => isOperationScopeActive(operationScope),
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
  const { documents } = tearleads;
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
      if (!operationScope) {
        return null;
      }
      const scopeActive = () => isOperationScopeActive(operationScope);
      if (engineClient) {
        return ensureEngineOrganizationProfileDocument({
          apiBaseUrl,
          client: engineClient,
          ensureOrganizationMetadataContainer,
          infraOverlay: runtime.infra,
          organizationId: operationScope.organizationId,
          profileDocumentId,
          scopeActive,
          tearleads,
          updateProfile,
        });
      }
      return ensureSdkOrganizationProfileDocument({
        documents,
        ensureOrganizationMetadataContainer,
        organizationId: operationScope.organizationId,
        scopeActive,
        tearleads,
        updateProfile,
      });
    },
    [
      apiBaseUrl,
      captureOperationScope,
      documents,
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
