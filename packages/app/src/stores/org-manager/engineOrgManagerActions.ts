import type {
  EngineClient,
  OrganizationDirectoryUser,
  OrganizationProfile,
  Organizations,
  Tearleads,
} from "@tearleads/client-sdk";
import type { EngineOrgReadModelResult } from "@tearleads/core/engine-wasm";
import { OrganizationDirectoryUserResponseSchema } from "@tearleads/validators/response";
import {
  projectEngineContainerGrants,
  projectEngineDataUsage,
  projectEngineDirectoryAndGroups,
  projectEngineGroupContainers,
  projectEngineGroupMembers,
  projectEngineUserDetail,
} from "../../providers/engine/engineOrgReadModelAdapter";
import {
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../../providers/engine/engineRemoteWorkflow";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";

export type OrgManagerOrganizationActions = Pick<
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
) {
  const scope = activeOrgScope(tearleads);
  if (!scope || !tearleads.network.online) {
    return undefined;
  }
  const outcome = await runEngineRemoteOrgWorkflow(client, {
    operation: "syncReadModel",
    organizationId: scope.organizationId,
    requesterUserId: scope.userId,
  });
  if (readRecordField(outcome, "outcome") === "access_denied") {
    return null;
  }
  const readModel = await fetchEngineOrgReadModel(client, scope);
  return readModel
    ? projectEngineDirectoryAndGroups(readModel, scope.userId)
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
): Pick<
  OrgManagerOrganizationActions,
  | "loadDirectoryAndGroups"
  | "loadDirectoryAndGroupsAfterMutation"
  | "loadGrants"
  | "loadGroupContainers"
  | "loadGroupMembers"
  | "loadLocalDirectoryAndGroups"
  | "loadUserDetail"
> {
  const loadDirectoryAndGroups = () =>
    syncEngineOrgReadModel(client, tearleads);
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
      return readModel
        ? projectEngineDirectoryAndGroups(readModel, scope.userId)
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
): Pick<
  OrgManagerOrganizationActions,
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
      const readModel = await fetchEngineOrgReadModel(client, scope);
      const members =
        beforeVersion === undefined && readModel
          ? projectEngineGroupMembers(readModel, groupId)
          : null;
      // The engine's `loadPolicyHistory` workflow currently returns only the
      // verified head summary without per-entry signer attribution or changes;
      // return null rather than fabricating signer metadata in the audit view.
      return { members, policyHistory: null };
    },
    loadLocalDataUsage,
    async loadPolicyHistory() {
      // Fail closed until `remoteOrgWorkflow("loadPolicyHistory")` returns
      // per-entry signer attribution and changes rather than only the head.
      return null;
    },
  };
}

function createEngineOrgProfileActions(
  client: EngineClient,
  tearleads: Tearleads,
): Pick<
  OrgManagerOrganizationActions,
  "setRosterTwoFactorRequired" | "updateProfile" | "updateRosterEntry"
> {
  return {
    async setRosterTwoFactorRequired(userId, required) {
      const scope = activeOrgScope(tearleads);
      if (!scope) return null;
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
}: EngineOrgManagerActionsInput): OrgManagerOrganizationActions & {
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
  const requireLegacyPolicyMutations = () => {
    if (tearleads.runtime.input().infra.dbStatus !== "ready") {
      throw new Error(
        "Group policy and grant mutations are not yet available in rust-engine-only mode.",
      );
    }
  };
  return {
    ...createEnginePolicyJournalActions(client, tearleads, apiBaseUrl),
    ...createEngineOrgDirectoryReadActions(client, tearleads),
    ...createEngineOrgUsageAndHistoryActions(client, tearleads),
    ...createEngineOrgProfileActions(client, tearleads),
    // Known Wave 7B boundary: group-policy and container-grant mutations
    // require multi-container key-epoch rekeying authored in `client-sdk`.
    // Fail closed explicitly when legacy SQLite is disabled so sentinel grant
    // fields from compact engine read models are never passed to legacy SDK.
    addUserToGroup: async (groupId, targetUserId, expectedGroupName) => {
      requireLegacyPolicyMutations();
      return tearleads.organizations.addUserToGroup({
        expectedGroupName,
        groupId,
        targetUserId,
      });
    },
    createGroup: async (name) => {
      requireLegacyPolicyMutations();
      return tearleads.organizations.createGroup(name);
    },
    deleteGroup: async (groupId) => {
      requireLegacyPolicyMutations();
      return tearleads.organizations.deleteGroup(groupId);
    },
    removeUserFromGroup: async (groupId, removedUserId, expectedGroupName) => {
      requireLegacyPolicyMutations();
      return tearleads.organizations.removeUserFromGroup({
        expectedGroupName,
        groupId,
        removedUserId,
      });
    },
    revokeGrant: async (grant) => {
      requireLegacyPolicyMutations();
      return tearleads.organizations.revokeGrant(grant);
    },
  };
}
