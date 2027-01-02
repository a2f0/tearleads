import { spyOn } from "bun:test";
import type {
  ContainerNode,
  OrganizationDirectoryUser,
  Tearleads,
} from "@tearleads/client-sdk";
import { useSyncExternalStore } from "react";
import * as SdkProvider from "../../../src/providers/sdk/TearleadsProvider";
import { ACTIONS_WITHOUT_ENGINE } from "../../../src/stores/org-manager/actionsWithoutEngine";
import * as OrgManagerProvider from "../../../src/stores/org-manager/OrgManagerProvider";
import { createRosterUserFixture } from "./directoryFixtures";

export const PROFILE_ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const PROFILE_USER_ID = "00000000-0000-4000-8000-000000000002";
export const PROFILE_CONTAINER_ID = "00000000-0000-4000-8000-000000000003";

export function profileEditorUser(
  documentId: string,
): OrganizationDirectoryUser {
  return createRosterUserFixture({
    createdAt: "2026-11-01T00:00:00.000Z",
    joinedAt: "2026-11-01T00:00:00.000Z",
    profileDocumentId: documentId,
    updatedAt: "2026-11-01T00:00:00.000Z",
    userId: PROFILE_USER_ID,
  });
}

export function installProfileEditorHost(
  sdk: Tearleads,
  overrides: Partial<
    ReturnType<typeof OrgManagerProvider.useOrgManagerActions>
  > = {},
) {
  const container: ContainerNode = {
    id: PROFILE_CONTAINER_ID,
    kind: "container",
    name: "Profile container",
    organizationId: PROFILE_ORGANIZATION_ID,
    parentId: null,
    syncState: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: "synced",
    },
  };
  const actions = {
    ...ACTIONS_WITHOUT_ENGINE,
    captureOperationScope: () => null,
    isOperationScopeActive: () => false,
    ensureRosterProfileDocument: async () => null,
    ensureOrganizationProfileDocument: async () => null,
    ensureRosterProfileContainer: async () => container,
    findRosterProfileContainer: async () => container,
    subscribeToContainers: () => () => undefined,
    ensureOrganizationMetadataContainer: async () => container,
  };
  const restoreRuntime = installProfileEditorRuntime(sdk);
  const actionsHook = spyOn(
    OrgManagerProvider,
    "useOrgManagerActions",
  ).mockReturnValue({ ...actions, ...overrides });
  return () => {
    actionsHook.mockRestore();
    restoreRuntime();
  };
}

export function installProfileEditorRuntime(sdk: Tearleads) {
  let version = sdk.runtime.version;
  const snapshot = (): SdkProvider.RuntimeSnapshot => {
    const input = sdk.runtime.input();
    return {
      ...input,
      auth: { ...input.auth, authToken: sdk.session.authToken },
      infra: { ...input.infra, dbId: sdk.database.id },
    };
  };
  let runtime = snapshot();
  const getSnapshot = () => {
    if (version !== sdk.runtime.version) {
      version = sdk.runtime.version;
      runtime = snapshot();
    }
    return runtime;
  };
  const sdkHook = spyOn(SdkProvider, "useTearleads").mockReturnValue(sdk);
  const runtimeHook = spyOn(
    SdkProvider,
    "useTearleadsRuntime",
  ).mockImplementation(() =>
    useSyncExternalStore(sdk.runtime.subscribe, getSnapshot, getSnapshot),
  );
  return () => {
    runtimeHook.mockRestore();
    sdkHook.mockRestore();
  };
}
