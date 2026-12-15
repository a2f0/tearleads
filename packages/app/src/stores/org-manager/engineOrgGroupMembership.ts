import type {
  EngineClient,
  OrganizationGroupMutationResult,
  Tearleads,
} from "@tearleads/client-sdk";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import {
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyMutationResponseSchema,
} from "@tearleads/validators/response";
import { verifyEngineRosterRecipient } from "../../providers/engine/engineContainerShareHelpers";
import type { EngineResolvedUserTarget } from "../../providers/engine/enginePolicyResolution";
import {
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../../providers/engine/engineRemoteWorkflow";
import { buildContainerRematBundle } from "./engineOrgContainerRemat";
import {
  assertJournalCommitted,
  buildOrgJournalSubmissionBase,
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
  resolveCachedTargets,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  buildEngineAddGroupMemberPolicy,
  buildEngineOrgDirectorySuccessor,
  buildEngineRotatedGroupPolicy,
  policyHeadFromBundle,
  policyHeadFromRequest,
  replaceDescriptorGroupHead,
} from "./engineOrgPolicyBuilders";
import {
  cacheCustomGroupNameIfCustom,
  externalAuthorityForGroupMutation,
  type LoadedOrgAndAdminsBundles,
  loadGroupPolicyBundle,
  loadOrgAndAdminsBundles,
  verifyExpectedGroupName,
} from "./engineOrgPolicyLoading";

type AddGroupMemberPolicyResult = Awaited<
  ReturnType<typeof buildEngineAddGroupMemberPolicy>
>;

async function resolveAddGroupTargetContext(input: {
  readonly env: OrgMutationEnv;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly orgContext: LoadedOrgAndAdminsBundles;
  readonly targetUserId: string;
}) {
  const { env, expectedGroupName, groupId, orgContext, targetUserId } = input;
  const { adminsBundle, descriptor } = orgContext;
  const groupBundle = await loadGroupPolicyBundle(env, orgContext, groupId);
  await verifyExpectedGroupName(env, groupBundle, expectedGroupName);
  const membersBundle =
    groupId === descriptor.memberGroupId
      ? groupBundle
      : await loadGroupPolicyBundle(env, orgContext, descriptor.memberGroupId);
  const needsMemberEnroll =
    groupId !== descriptor.memberGroupId &&
    !membersBundle.currentProjection.some((m) => m.userId === targetUserId);
  const allUserIds = [
    ...adminsBundle.currentProjection.map((m) => m.userId),
    ...groupBundle.currentProjection.map((m) => m.userId),
    ...(needsMemberEnroll
      ? membersBundle.currentProjection.map((m) => m.userId)
      : []),
    targetUserId,
  ];
  await resolveTargetsForUsers(env, allUserIds);
  const targetUser = env.targetCache.get(targetUserId);
  if (!targetUser) {
    throw new Error("Group target identity is unavailable");
  }
  return { groupBundle, membersBundle, needsMemberEnroll, targetUser };
}

async function buildAddGroupPolicies(input: {
  readonly env: OrgMutationEnv;
  readonly groupBundle: PrincipalPolicyBundleResponse;
  readonly groupId: string;
  readonly membersBundle: PrincipalPolicyBundleResponse;
  readonly needsMemberEnroll: boolean;
  readonly orgContext: LoadedOrgAndAdminsBundles;
  readonly targetUser: EngineResolvedUserTarget;
}) {
  const {
    env,
    groupBundle,
    groupId,
    membersBundle,
    needsMemberEnroll,
    orgContext,
    targetUser,
  } = input;
  const { adminsBundle, descriptor, orgBundle } = orgContext;
  const adminsHead = policyHeadFromBundle(adminsBundle);
  let memberPolicyResult: AddGroupMemberPolicyResult | undefined;
  if (needsMemberEnroll) {
    memberPolicyResult = await buildEngineAddGroupMemberPolicy({
      client: env.client,
      current: membersBundle,
      currentTargets: resolveCachedTargets(
        env,
        membersBundle.currentProjection.map((m) => m.userId),
      ),
      externalAuthority: externalAuthorityForGroupMutation(
        membersBundle.currentProjection,
        env.userId,
        adminsHead,
      ),
      isAdminsGroup: false,
      signer: env.signer,
      target: targetUser,
      unwrapSecretKeys: env.unwrapSecretKeys,
    });
  }
  const isAdminsGroup = groupId === descriptor.adminGroupId;
  const groupPolicyResult = await buildEngineAddGroupMemberPolicy({
    client: env.client,
    current: groupBundle,
    currentTargets: resolveCachedTargets(
      env,
      groupBundle.currentProjection.map((m) => m.userId),
    ),
    externalAuthority: isAdminsGroup
      ? null
      : externalAuthorityForGroupMutation(
          groupBundle.currentProjection,
          env.userId,
          adminsHead,
        ),
    isAdminsGroup,
    signer: env.signer,
    target: targetUser,
    unwrapSecretKeys: env.unwrapSecretKeys,
  });
  const nextGroupHead = await policyHeadFromRequest(groupPolicyResult.request);
  let nextDescriptor = replaceDescriptorGroupHead(descriptor, nextGroupHead);
  if (memberPolicyResult) {
    nextDescriptor = replaceDescriptorGroupHead(
      nextDescriptor,
      await policyHeadFromRequest(memberPolicyResult.request),
    );
  }
  const nextAdminProjection = isAdminsGroup
    ? groupPolicyResult.request.projection
    : adminsBundle.currentProjection;
  const organizationPolicy = await buildEngineOrgDirectorySuccessor({
    adminProjection: nextAdminProjection,
    adminTargets: resolveCachedTargets(
      env,
      nextAdminProjection.map((m) => m.userId),
    ),
    client: env.client,
    currentOrg: orgBundle,
    nextDescriptor,
    signer: env.signer,
    unwrapSecretKeys: env.unwrapSecretKeys,
  });
  return {
    groupPolicyResult,
    memberPolicyResult,
    nextGroupHead,
    organizationPolicy,
  };
}

async function buildAddGroupRematerialize(input: {
  readonly env: OrgMutationEnv;
  readonly groupBundle: PrincipalPolicyBundleResponse;
  readonly groupId: string;
  readonly groupPolicyResult: AddGroupMemberPolicyResult;
  readonly memberPolicyResult: AddGroupMemberPolicyResult | undefined;
  readonly membersBundle: PrincipalPolicyBundleResponse;
  readonly orgContext: LoadedOrgAndAdminsBundles;
}) {
  const {
    env,
    groupBundle,
    groupId,
    groupPolicyResult,
    memberPolicyResult,
    membersBundle,
    orgContext,
  } = input;
  const { adminsBundle, adminsExternalAuthority, descriptor, signers } =
    orgContext;
  const groupBundles: Array<{
    readonly bundle: PrincipalPolicyBundleResponse;
    readonly nextRequest?: PutPrincipalPolicyRequest | undefined;
  }> = [{ bundle: groupBundle, nextRequest: groupPolicyResult.request }];
  if (memberPolicyResult) {
    groupBundles.push({
      bundle: membersBundle,
      nextRequest: memberPolicyResult.request,
    });
  } else if (groupId !== descriptor.memberGroupId) {
    groupBundles.push({ bundle: membersBundle });
  }
  if (groupId !== descriptor.adminGroupId) {
    groupBundles.push({ bundle: adminsBundle });
  }
  return buildContainerRematBundle({
    adminsExternalAuthority,
    descriptor,
    env,
    groupBundles,
    groupGrants: groupBundle.currentGrants,
    groupKeyRotated: groupPolicyResult.keyRotated,
    ...(memberPolicyResult
      ? {
          memberGrants: membersBundle.currentGrants,
          memberGroupId: descriptor.memberGroupId,
          memberKeyRotated: memberPolicyResult.keyRotated,
          preCommitGroupBundle: groupBundle,
        }
      : {}),
    signers,
  });
}

export async function addEngineUserToGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly targetUserId: string;
  readonly tearleads: Tearleads;
}): Promise<OrganizationGroupMutationResult> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  if (input.targetUserId !== env.userId) {
    await verifyEngineRosterRecipient({
      client: env.client,
      membersGroupId: env.readModel.state?.memberGroupId,
      membersStateHash: env.readModel.state?.memberGroupStateHash,
      organizationId: env.organizationId,
      userId: input.targetUserId,
    });
  }
  const orgContext = await loadOrgAndAdminsBundles(env);
  const { groupBundle, membersBundle, needsMemberEnroll, targetUser } =
    await resolveAddGroupTargetContext({
      env,
      expectedGroupName: input.expectedGroupName,
      groupId: input.groupId,
      orgContext,
      targetUserId: input.targetUserId,
    });
  const {
    groupPolicyResult,
    memberPolicyResult,
    nextGroupHead,
    organizationPolicy,
  } = await buildAddGroupPolicies({
    env,
    groupBundle,
    groupId: input.groupId,
    membersBundle,
    needsMemberEnroll,
    orgContext,
    targetUser,
  });
  const rematerialize = await buildAddGroupRematerialize({
    env,
    groupBundle,
    groupId: input.groupId,
    groupPolicyResult,
    memberPolicyResult,
    membersBundle,
    orgContext,
  });
  const outcome = await runEngineRemoteOrgWorkflow(env.client, {
    ...buildOrgJournalSubmissionBase(env, input.groupId),
    operation: "addUserToGroup",
    ...(rematerialize ? { rematerialize } : {}),
    request: {
      groupPolicy: groupPolicyResult.request,
      ...(memberPolicyResult
        ? { memberPolicy: memberPolicyResult.request }
        : {}),
      organizationPolicy,
    },
  });
  const response = assertJournalCommitted(
    outcome,
    "Group membership update failed",
  );
  cacheCustomGroupNameIfCustom(
    env,
    orgContext.descriptor,
    input.groupId,
    nextGroupHead.stateHash,
    input.expectedGroupName,
  );
  const directoryAndGroups = await reconcileAfterOrgMutation(
    env,
    readRecordField(outcome, "readModelApplied") === true,
  );
  return {
    directoryAndGroups,
    receipt: PrincipalPolicyMutationResponseSchema.parse(
      readRecordField(response, "groupPolicy"),
    ),
  };
}

async function buildRemoveGroupPoliciesAndRemat(input: {
  readonly env: OrgMutationEnv;
  readonly groupBundle: PrincipalPolicyBundleResponse;
  readonly groupId: string;
  readonly nextProjection: PrincipalPolicyBundleResponse["currentProjection"];
  readonly orgContext: LoadedOrgAndAdminsBundles;
  readonly remainingIds: ReadonlyArray<string>;
}) {
  const {
    env,
    groupBundle,
    groupId,
    nextProjection,
    orgContext,
    remainingIds,
  } = input;
  const {
    adminsBundle,
    adminsExternalAuthority,
    descriptor,
    orgBundle,
    signers,
  } = orgContext;
  const adminsHead = policyHeadFromBundle(adminsBundle);
  const isAdminsGroup = groupId === descriptor.adminGroupId;
  const groupPolicy = await buildEngineRotatedGroupPolicy({
    current: groupBundle,
    externalAuthority: isAdminsGroup
      ? null
      : externalAuthorityForGroupMutation(
          groupBundle.currentProjection,
          env.userId,
          adminsHead,
        ),
    nextGrants: groupBundle.currentGrants,
    nextProjection,
    nextTargets: resolveCachedTargets(env, remainingIds),
    signer: env.signer,
  });
  const nextAdminProjection = isAdminsGroup
    ? groupPolicy.projection
    : adminsBundle.currentProjection;
  const nextGroupHead = await policyHeadFromRequest(groupPolicy);
  const organizationPolicy = await buildEngineOrgDirectorySuccessor({
    adminProjection: nextAdminProjection,
    adminTargets: resolveCachedTargets(
      env,
      nextAdminProjection.map((m) => m.userId),
    ),
    client: env.client,
    currentOrg: orgBundle,
    nextDescriptor: replaceDescriptorGroupHead(descriptor, nextGroupHead),
    signer: env.signer,
    unwrapSecretKeys: env.unwrapSecretKeys,
  });
  const rematerialize = await buildContainerRematBundle({
    adminsExternalAuthority,
    descriptor,
    env,
    groupBundles: [
      { bundle: groupBundle, nextRequest: groupPolicy },
      ...(isAdminsGroup ? [] : [{ bundle: adminsBundle }]),
    ],
    groupGrants: groupBundle.currentGrants,
    groupKeyRotated: true,
    signers,
  });
  return { groupPolicy, nextGroupHead, organizationPolicy, rematerialize };
}

export async function removeEngineUserFromGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly removedUserId: string;
  readonly tearleads: Tearleads;
}): Promise<OrganizationGroupMutationResult> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  const orgContext = await loadOrgAndAdminsBundles(env);
  const groupBundle = await loadGroupPolicyBundle(
    env,
    orgContext,
    input.groupId,
  );
  await verifyExpectedGroupName(env, groupBundle, input.expectedGroupName);
  const nextProjection = groupBundle.currentProjection.filter(
    (m) => m.userId !== input.removedUserId,
  );
  if (nextProjection.length === groupBundle.currentProjection.length) {
    throw new Error("User is not a member of this group");
  }
  const remainingIds = nextProjection.map((m) => m.userId);
  const adminIds = orgContext.adminsBundle.currentProjection.map(
    (m) => m.userId,
  );
  await resolveTargetsForUsers(env, [...remainingIds, ...adminIds]);
  const { groupPolicy, nextGroupHead, organizationPolicy, rematerialize } =
    await buildRemoveGroupPoliciesAndRemat({
      env,
      groupBundle,
      groupId: input.groupId,
      nextProjection,
      orgContext,
      remainingIds,
    });
  const outcome = await runEngineRemoteOrgWorkflow(env.client, {
    ...buildOrgJournalSubmissionBase(env, input.groupId),
    operation: "removeUserFromGroup",
    ...(rematerialize ? { rematerialize } : {}),
    request: { groupPolicy, organizationPolicy },
  });
  const response = assertJournalCommitted(
    outcome,
    "Group membership update failed",
  );
  cacheCustomGroupNameIfCustom(
    env,
    orgContext.descriptor,
    input.groupId,
    nextGroupHead.stateHash,
    input.expectedGroupName,
  );
  const directoryAndGroups = await reconcileAfterOrgMutation(
    env,
    readRecordField(outcome, "readModelApplied") === true,
  );
  return {
    directoryAndGroups,
    receipt: PrincipalPolicyMutationResponseSchema.parse(
      readRecordField(response, "groupPolicy"),
    ),
  };
}
