import type {
  EngineOrgReadModelResult,
  EngineRemoteOrgWorkflowInput,
} from "@tearleads/core/engine-wasm";
import { OrganizationDirectoryUserResponseSchema } from "@tearleads/validators/response";
import type {
  OrganizationDirectoryUser,
  OrganizationProfile,
  Organizations,
} from "../../client";
import { errorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import { showEngineDirectoryAndGroups } from "./engineGroupNames";
import {
  addEngineUserToGroup,
  createEngineOrganizationGroup,
  deleteEngineOrganizationGroup,
  removeEngineUserFromGroup,
  revokeEngineOrganizationGrant,
} from "./engineOrgGroupMutations";
import {
  loadEngineGroupPolicyHistory,
  loadEngineOrganizationPolicyHistory,
  loadLocalEngineOrganizationPolicyHistory,
} from "./engineOrgPolicyHistory";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";
import {
  projectEngineContainerGrants,
  projectEngineDataUsage,
  projectEngineGroupContainers,
  projectEngineGroupMembers,
  projectEngineUserDetail,
} from "./engineOrgReadModelAdapter";

export type EngineOrganizationActions = Pick<
  Organizations,
  | "readPendingPolicyMutation"
  | "retryPendingPolicyMutation"
  | "abandonPendingPolicyMutation"
  | "discardUnreadablePolicyMutation"
  | "createGroup"
  | "deleteGroup"
  | "loadDataUsage"
  | "loadDeviceDataUsage"
  | "loadDirectoryAndGroups"
  | "loadDirectoryAndGroupsAfterMutation"
  | "loadGrants"
  | "loadGroupContainers"
  | "loadGroupMembers"
  | "loadGroupPresentationDetails"
  | "loadLocalDataUsage"
  | "loadLocalDirectoryAndGroups"
  | "loadLocalPolicyHistory"
  | "loadPolicyHistory"
  | "loadUserDetail"
  | "revokeGrant"
  | "setRosterTwoFactorRequired"
  | "updateProfile"
  | "updateRosterEntry"
>;

export interface EngineOrgManagerActionsInput {
  readonly apiBaseUrl?: string | undefined;
  readonly client: EngineClient;
  readonly tearleads: Tearleads;
}

interface ActiveOrgScope {
  readonly organizationId: string;
  readonly userId: string;
}

function activeOrgScope(tearleads: Tearleads): ActiveOrgScope | null {
  const runtime = tearleads.runtime.input();
  const organizationId =
    runtime.auth.organizationId ?? tearleads.session.organizationId;
  const userId = runtime.auth.userId ?? tearleads.session.userId;
  if (!runtime.auth.isAuthenticated || !organizationId || !userId) {
    return null;
  }
  return { organizationId, userId };
}

async function fetchEngineOrgReadModel(
  client: EngineClient,
  scope: ActiveOrgScope,
): Promise<EngineOrgReadModelResult | null> {
  const response = await client.dispatch({
    method: "getOrgReadModel",
    organizationId: scope.organizationId,
    requesterUserId: scope.userId,
  });
  return response.kind === "orgReadModel" ? response.readModel : null;
}

function readRosterUser(
  data: Readonly<Record<string, unknown>>,
): OrganizationDirectoryUser | null {
  const parsed = OrganizationDirectoryUserResponseSchema.safeParse(
    readRecordField(data, "rosterUser"),
  );
  return parsed.success ? parsed.data : null;
}

async function showStoredDirectoryAndGroups(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
) {
  const scope = activeOrgScope(tearleads);
  const readModel = scope && (await fetchEngineOrgReadModel(client, scope));
  if (!readModel) return null;
  const { userId } = scope;
  return showEngineDirectoryAndGroups({
    apiBaseUrl,
    client,
    readModel,
    tearleads,
    userId,
  });
}

async function syncEngineOrgReadModel(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
) {
  const scope = activeOrgScope(tearleads);
  if (!scope || !tearleads.network.online) {
    return undefined;
  }
  await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
  const outcome = await runEngineRemoteOrgWorkflow(client, {
    operation: "syncReadModel",
    organizationId: scope.organizationId,
    requesterUserId: scope.userId,
  });
  if (readRecordField(outcome, "outcome") === "access_denied") {
    return null;
  }
  return showStoredDirectoryAndGroups(client, tearleads, apiBaseUrl);
}

async function withOrgReadModel<T>(
  client: EngineClient,
  tearleads: Tearleads,
  project: (readModel: EngineOrgReadModelResult, scope: ActiveOrgScope) => T,
): Promise<T | null> {
  const scope = activeOrgScope(tearleads);
  const readModel = scope && (await fetchEngineOrgReadModel(client, scope));
  return readModel ? project(readModel, scope) : null;
}

function createEngineOrgDirectoryReadActions(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Pick<
  EngineOrganizationActions,
  | "loadDirectoryAndGroups"
  | "loadDirectoryAndGroupsAfterMutation"
  | "loadGrants"
  | "loadGroupContainers"
  | "loadGroupMembers"
  | "loadLocalDirectoryAndGroups"
  | "loadUserDetail"
> {
  const loadDirectoryAndGroups = async () =>
    (await syncEngineOrgReadModel(client, tearleads, apiBaseUrl)) ?? null;
  return {
    loadDirectoryAndGroups,
    loadDirectoryAndGroupsAfterMutation: loadDirectoryAndGroups,
    loadGrants: () =>
      withOrgReadModel(client, tearleads, projectEngineContainerGrants),
    loadGroupContainers: (groupId) =>
      withOrgReadModel(client, tearleads, (readModel) =>
        projectEngineGroupContainers(readModel, groupId),
      ),
    async loadGroupMembers(groupId, options) {
      const scope = activeOrgScope(tearleads);
      if (!scope || groupId.length === 0) return null;
      if (options?.reconcile !== false) {
        const reconciled = await syncEngineOrgReadModel(
          client,
          tearleads,
          apiBaseUrl,
        ).catch(() => undefined);
        if (reconciled === undefined) return null;
      }
      const readModel = await fetchEngineOrgReadModel(client, scope);
      return readModel ? projectEngineGroupMembers(readModel, groupId) : null;
    },
    loadLocalDirectoryAndGroups: () =>
      showStoredDirectoryAndGroups(client, tearleads, apiBaseUrl),
    loadUserDetail: (userId) =>
      withOrgReadModel(client, tearleads, (readModel, scope) =>
        projectEngineUserDetail(readModel, userId, scope.userId),
      ),
  };
}

function createEngineOrgUsageAndHistoryActions(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Pick<
  EngineOrganizationActions,
  | "loadDataUsage"
  | "loadDeviceDataUsage"
  | "loadGroupPresentationDetails"
  | "loadLocalDataUsage"
  | "loadLocalPolicyHistory"
  | "loadPolicyHistory"
> {
  const loadLocalDataUsage = () =>
    withOrgReadModel(client, tearleads, projectEngineDataUsage);
  return {
    async loadDataUsage() {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
      const local = await loadLocalDataUsage();
      if (!tearleads.network.online) return local;
      try {
        await ensureAuthenticatedEngineSyncSession(
          client,
          apiBaseUrl,
          tearleads,
        );
        const outcome = await runEngineRemoteOrgWorkflow(client, {
          operation: "syncDataUsage",
          organizationId: scope.organizationId,
          requesterUserId: scope.userId,
        });
        if (readRecordField(outcome, "outcome") === "access_denied")
          return null;
        return await loadLocalDataUsage();
      } catch {
        return local;
      }
    },
    async loadDeviceDataUsage() {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
      const response = await client.dispatch({
        method: "measureOrgDeviceDataUsage",
        organizationId: scope.organizationId,
      });
      return response.kind === "orgDeviceDataUsage" ? response.usage : null;
    },
    async loadGroupPresentationDetails(groupId, beforeVersion) {
      const scope = activeOrgScope(tearleads);
      if (!scope || groupId.length === 0) {
        return { members: null, policyHistory: null };
      }
      const history = { apiBaseUrl, client, groupId, tearleads };
      if (beforeVersion !== undefined) {
        const policyHistory = await loadEngineGroupPolicyHistory({
          ...history,
          beforeVersion,
        });
        return { members: null, policyHistory };
      }
      const readModel = await fetchEngineOrgReadModel(client, scope);
      const members = readModel
        ? projectEngineGroupMembers(readModel, groupId)
        : null;
      try {
        const policyHistory = await loadEngineGroupPolicyHistory(history);
        return { members, policyHistory };
      } catch (error: unknown) {
        // The members are held here, so the history's failure is not theirs.
        const policyHistoryError = errorMessage(error);
        return { members, policyHistory: null, policyHistoryError };
      }
    },
    loadLocalDataUsage,
    loadLocalPolicyHistory: async (beforeVersion) => {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
      return loadLocalEngineOrganizationPolicyHistory({
        beforeVersion,
        client,
        organizationId: scope.organizationId,
        userId: scope.userId,
      });
    },
    loadPolicyHistory: (beforeVersion) =>
      loadEngineOrganizationPolicyHistory({
        apiBaseUrl,
        beforeVersion,
        client,
        tearleads,
      }),
  };
}

function createEngineOrgProfileActions(
  client: EngineClient,
  tearleads: Tearleads,
  apiBaseUrl: string,
): Pick<
  EngineOrganizationActions,
  "setRosterTwoFactorRequired" | "updateProfile" | "updateRosterEntry"
> {
  /** Has the server change the user's organization. Null if there is none. */
  async function change<T>(
    request: (organizationId: string) => EngineRemoteOrgWorkflowInput,
    read: (
      data: Readonly<Record<string, unknown>>,
      organizationId: string,
    ) => T,
  ): Promise<T | null> {
    const scope = activeOrgScope(tearleads);
    if (!scope) return null;
    const { organizationId } = scope;
    await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
    return read(
      await runEngineRemoteOrgWorkflow(client, request(organizationId)),
      organizationId,
    );
  }
  return {
    setRosterTwoFactorRequired: (userId, required) =>
      change(
        (organizationId) => ({
          operation: "setRosterTwoFactorRequired",
          organizationId,
          required,
          userId,
        }),
        readRosterUser,
      ),
    updateProfile: (profileDocumentId) =>
      change(
        (organizationId) => ({
          operation: "updateOrgProfile",
          organizationId,
          profileDocumentId,
        }),
        (data, organizationId): OrganizationProfile => {
          const resolvedProfileId = readRecordField(data, "profileDocumentId");
          return {
            organizationId: String(
              readRecordField(data, "organizationId") ?? organizationId,
            ),
            profileDocumentId:
              typeof resolvedProfileId === "string" ? resolvedProfileId : null,
          };
        },
      ),
    updateRosterEntry: (userId, profileDocumentId) =>
      change(
        (organizationId) => ({
          operation: "updateRosterEntry",
          organizationId,
          profileDocumentId,
          userId,
        }),
        readRosterUser,
      ),
  };
}

export function createEngineOrgManagerActions({
  apiBaseUrl = "",
  client,
  tearleads,
}: EngineOrgManagerActionsInput): EngineOrganizationActions & {
  addUserToGroup: (
    groupId: string,
    targetUserId: string,
    expectedGroupName: string,
  ) => ReturnType<Organizations["addUserToGroup"]>;
  removeUserFromGroup: (
    groupId: string,
    removedUserId: string,
    expectedGroupName: string,
  ) => ReturnType<Organizations["removeUserFromGroup"]>;
} {
  return {
    ...createEnginePolicyJournalActions(client, tearleads, apiBaseUrl),
    ...createEngineOrgDirectoryReadActions(client, tearleads, apiBaseUrl),
    ...createEngineOrgUsageAndHistoryActions(client, tearleads, apiBaseUrl),
    ...createEngineOrgProfileActions(client, tearleads, apiBaseUrl),
    addUserToGroup: (groupId, targetUserId, expectedGroupName) =>
      addEngineUserToGroup({
        apiBaseUrl,
        client,
        expectedGroupName,
        groupId,
        targetUserId,
        tearleads,
      }),
    createGroup: (name) =>
      createEngineOrganizationGroup({
        apiBaseUrl,
        client,
        name,
        tearleads,
      }),
    deleteGroup: (groupId) =>
      deleteEngineOrganizationGroup({
        apiBaseUrl,
        client,
        groupId,
        tearleads,
      }),
    removeUserFromGroup: (groupId, removedUserId, expectedGroupName) =>
      removeEngineUserFromGroup({
        apiBaseUrl,
        client,
        expectedGroupName,
        groupId,
        removedUserId,
        tearleads,
      }),
    revokeGrant: (grant) =>
      revokeEngineOrganizationGrant({
        apiBaseUrl,
        client,
        grant,
        tearleads,
      }),
  };
}
