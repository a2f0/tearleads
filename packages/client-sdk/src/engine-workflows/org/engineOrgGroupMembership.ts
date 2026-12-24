import type { EngineRemoteGroupCommitChange } from "@tearleads/core/engine-wasm";
import { PrincipalPolicyMutationResponseSchema } from "@tearleads/validators/response";
import type { OrganizationGroupMutationResult } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { installMissingSyncCredentials } from "../engineLiveSyncCredentials";
import { readRecordField } from "../engineRemoteWorkflow";
import { verifyEngineRosterRecipient } from "./engineContainerShareHelpers";
import {
  commitEngineGroupChange,
  runEngineGroupChange,
} from "./engineOrgGroupCommit";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  cacheCustomGroupNameIfCustom,
  type LoadedOrgAndAdminsBundles,
  loadGroupPolicyBundle,
  loadOrgAndAdminsBundles,
  verifyExpectedGroupName,
} from "./engineOrgPolicyLoading";

async function commitMembershipChange(input: {
  readonly change: EngineRemoteGroupCommitChange;
  readonly env: OrgMutationEnv;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly loadedGroupIds: ReadonlyArray<string>;
  readonly orgContext: LoadedOrgAndAdminsBundles;
  readonly rewritesContainers: boolean;
}): Promise<OrganizationGroupMutationResult> {
  const { env, expectedGroupName, groupId, orgContext } = input;
  const { groupHead, readModelApplied, response } =
    await commitEngineGroupChange({
      change: input.change,
      env,
      failureMessage: "Group membership update failed",
      groupId,
      loadedGroupIds: input.loadedGroupIds,
      orgContext,
      rewritesContainers: input.rewritesContainers,
    });
  if (groupHead) {
    cacheCustomGroupNameIfCustom(
      env,
      orgContext.descriptor,
      groupId,
      groupHead.stateHash,
      expectedGroupName,
    );
  }
  return {
    directoryAndGroups: await reconcileAfterOrgMutation(env, readModelApplied),
    receipt: PrincipalPolicyMutationResponseSchema.parse(
      readRecordField(response, "groupPolicy"),
    ),
  };
}

export async function addEngineUserToGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly targetUserId: string;
  readonly tearleads: Tearleads;
}): Promise<OrganizationGroupMutationResult> {
  const { expectedGroupName, groupId, targetUserId } = input;
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  if (targetUserId !== env.userId) {
    await verifyEngineRosterRecipient({
      client: env.client,
      membersGroupId: env.readModel.state?.memberGroupId,
      membersStateHash: env.readModel.state?.memberGroupStateHash,
      organizationId: env.organizationId,
      userId: targetUserId,
    });
  }
  const orgContext = await loadOrgAndAdminsBundles(env);
  const { adminsBundle, descriptor } = orgContext;
  const groupBundle = await loadGroupPolicyBundle(env, orgContext, groupId);
  await verifyExpectedGroupName(env, groupBundle, expectedGroupName);
  const membersBundle =
    groupId === descriptor.memberGroupId
      ? groupBundle
      : await loadGroupPolicyBundle(env, orgContext, descriptor.memberGroupId);
  // The engine enrols a user who is not in Members yet with the same commit.
  const changedBundles = membersBundle.currentProjection.some(
    (m) => m.userId === targetUserId,
  )
    ? [groupBundle]
    : [groupBundle, membersBundle];
  await resolveTargetsForUsers(env, [
    ...adminsBundle.currentProjection.map((m) => m.userId),
    ...changedBundles.flatMap((b) => b.currentProjection.map((m) => m.userId)),
    targetUserId,
  ]);
  const targetUser = env.targetCache.get(targetUserId);
  if (!targetUser) {
    throw new Error("Group target identity is unavailable");
  }
  return commitMembershipChange({
    change: {
      identityBundleFingerprint: targetUser.identityBundleFingerprint,
      operation: "addUserToGroup",
      userId: targetUserId,
    },
    env,
    expectedGroupName,
    groupId,
    loadedGroupIds: [
      groupId,
      descriptor.adminGroupId,
      descriptor.memberGroupId,
    ],
    orgContext,
    rewritesContainers: changedBundles.some((b) => b.currentGrants.length > 0),
  });
}

/**
 * Takes a person out of a group. The engine reads the group and everybody who keeps access,
 * and changes nothing if the group is not called `expectedGroupName`.
 */
export async function removeEngineUserFromGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly removedUserId: string;
  readonly tearleads: Tearleads;
}): Promise<OrganizationGroupMutationResult> {
  const { groupId } = input;
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  await installMissingSyncCredentials(env.client, env.credentials);
  const removed = await runEngineGroupChange(
    env.client,
    {
      author: env.credentials.author,
      chosenGroupName: input.expectedGroupName,
      groupId,
      operation: "removeUserFromGroup",
      ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
      scope: env.journalScope,
      userId: input.removedUserId,
    },
    "Group membership update failed",
  );
  return {
    directoryAndGroups: await reconcileAfterOrgMutation(
      env,
      removed?.readModelApplied === true,
    ),
    receipt: removed
      ? PrincipalPolicyMutationResponseSchema.parse(
          readRecordField(removed.response, "groupPolicy"),
        )
      : null,
  };
}
