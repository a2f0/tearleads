import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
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
import {
  addEngineUserToGroup,
  createEngineOrganizationGroup,
  deleteEngineOrganizationGroup,
  hydrateEngineCustomGroupNames,
  removeEngineUserFromGroup,
  revokeEngineOrganizationGrant,
} from "./engineOrgGroupMutations";
import {
  loadEngineGroupPolicyHistory,
  loadEngineOrganizationPolicyHistory,
} from "./engineOrgPolicyHistory";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";
import {
  projectEngineContainerGrants,
  projectEngineDataUsage,
  projectEngineDirectoryAndGroups,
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

async function fetchContainerDisplayNames(
  client: EngineClient,
  organizationId: string,
): Promise<Map<string, string | null>> {
  const response = await client.dispatch({
    method: "listContainers",
    organizationId,
  });
  const map = new Map<string, string | null>();
  if (response.kind === "containers") {
    for (const container of response.containers) {
      map.set(container.id, container.displayName ?? null);
    }
  }
  return map;
}

function parseRosterUser(value: unknown): OrganizationDirectoryUser | null {
  const parsed = OrganizationDirectoryUserResponseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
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
  const readModel = await fetchEngineOrgReadModel(client, scope);
  const projected = readModel
    ? projectEngineDirectoryAndGroups(readModel, scope.userId)
    : null;
  return projected
    ? hydrateEngineCustomGroupNames({
        apiBaseUrl,
        client,
        directory: projected,
        tearleads,
      })
    : null;
}

async function withOrgReadModelAndNames<T>(
  client: EngineClient,
  tearleads: Tearleads,
  project: (
    readModel: EngineOrgReadModelResult,
    names: ReadonlyMap<string, string | null>,
    scope: ActiveOrgScope,
  ) => T,
): Promise<T | null> {
  const scope = activeOrgScope(tearleads);
  if (!scope) return null;
  const [readModel, names] = await Promise.all([
    fetchEngineOrgReadModel(client, scope),
    fetchContainerDisplayNames(client, scope.organizationId),
  ]);
  return readModel ? project(readModel, names, scope) : null;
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
      withOrgReadModelAndNames(client, tearleads, (readModel, names) =>
        projectEngineContainerGrants(readModel, names),
      ),
    loadGroupContainers: (groupId) =>
      withOrgReadModelAndNames(client, tearleads, (readModel, names) =>
        projectEngineGroupContainers(readModel, groupId, names),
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
    async loadLocalDirectoryAndGroups() {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
      const readModel = await fetchEngineOrgReadModel(client, scope);
      const projected = readModel
        ? projectEngineDirectoryAndGroups(readModel, scope.userId)
        : null;
      return projected
        ? hydrateEngineCustomGroupNames({
            apiBaseUrl,
            client,
            directory: projected,
            tearleads,
          })
        : null;
    },
    loadUserDetail: (userId) =>
      withOrgReadModelAndNames(client, tearleads, (readModel, names, scope) =>
        projectEngineUserDetail(readModel, userId, scope.userId, names),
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
  | "loadPolicyHistory"
> {
  const loadLocalDataUsage: Organizations["loadLocalDataUsage"] = async () => {
    const scope = activeOrgScope(tearleads);
    if (!scope) return null;
    const readModel = await fetchEngineOrgReadModel(client, scope);
    return readModel ? projectEngineDataUsage(readModel) : null;
  };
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
  return {
    async setRosterTwoFactorRequired(userId, required) {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
      await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
      const data = await runEngineRemoteOrgWorkflow(client, {
        operation: "setRosterTwoFactorRequired",
        organizationId: scope.organizationId,
        required,
        userId,
      });
      return parseRosterUser(readRecordField(data, "rosterUser"));
    },
    async updateProfile(profileDocumentId) {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
      await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
      const data = await runEngineRemoteOrgWorkflow(client, {
        operation: "updateOrgProfile",
        organizationId: scope.organizationId,
        profileDocumentId,
      });
      const resolvedProfileId = readRecordField(data, "profileDocumentId");
      return {
        organizationId: String(
          readRecordField(data, "organizationId") ?? scope.organizationId,
        ),
        profileDocumentId:
          typeof resolvedProfileId === "string" ? resolvedProfileId : null,
      } satisfies OrganizationProfile;
    },
    async updateRosterEntry(userId, profileDocumentId) {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
      await ensureAuthenticatedEngineSyncSession(client, apiBaseUrl, tearleads);
      const data = await runEngineRemoteOrgWorkflow(client, {
        operation: "updateRosterEntry",
        organizationId: scope.organizationId,
        profileDocumentId,
        userId,
      });
      return parseRosterUser(readRecordField(data, "rosterUser"));
    },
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
