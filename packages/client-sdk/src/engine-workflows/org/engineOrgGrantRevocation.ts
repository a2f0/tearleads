import type { EngineRemoteGroupCommitRematInput } from "@tearleads/core/engine-wasm";
import {
  ContainerMutationResponseSchema,
  type PrincipalPolicyBundleResponse,
  PrincipalPolicyMutationResponseSchema,
} from "@tearleads/validators/response";
import type { OrganizationContainerGrant, Organizations } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import {
  runEngineRemoteContainerMutation,
  runEngineSyncQueryContainerProjections,
} from "./engineContainerRemoteWorkflow";
import {
  buildContainerRematBundle,
  buildSignerPublicKeysForRemat,
  mapRematUserTargets,
  mergeCallerGroupSecretKeys,
} from "./engineOrgContainerRemat";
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
  buildEngineOrgDirectorySuccessor,
  buildEngineRotatedGroupPolicy,
  buildRematGroupPolicyRef,
  policyHeadFromBundle,
  policyHeadFromRequest,
  replaceDescriptorGroupHead,
  unwrapGroupSecretKeysByEpochId,
} from "./engineOrgPolicyBuilders";
import {
  externalAuthorityForGroupMutation,
  type LoadedOrgAndAdminsBundles,
  loadGroupPolicyBundle,
  loadOrgAndAdminsBundles,
} from "./engineOrgPolicyLoading";

function readProjectionDirectGrants(
  projection: Readonly<Record<string, unknown>>,
): ReadonlyArray<unknown> {
  const path = readRecordField(projection, "path");
  const leaf = Array.isArray(path) ? path.at(-1) : null;
  const leafState = isPlainRecord(leaf) ? readRecordField(leaf, "state") : null;
  const rawGrants = isPlainRecord(leafState)
    ? readRecordField(leafState, "directGrants")
    : null;
  return Array.isArray(rawGrants) ? rawGrants : [];
}

function collectRemainingUserGrantSubjects(input: {
  readonly adminGroupId: string;
  readonly projection: Readonly<Record<string, unknown>>;
  readonly revokedUserId: string;
  readonly selfUserId: string;
}): {
  readonly remainingGroupIds: ReadonlySet<string>;
  readonly remainingUserIds: ReadonlySet<string>;
} {
  const remainingUserIds = new Set<string>([input.selfUserId]);
  const remainingGroupIds = new Set<string>([input.adminGroupId]);
  for (const grant of readProjectionDirectGrants(input.projection)) {
    if (!isPlainRecord(grant)) continue;
    const subjectType = readNonEmptyString(
      readRecordField(grant, "subjectType"),
    );
    const subjectId = readNonEmptyString(readRecordField(grant, "subjectId"));
    if (
      subjectType === "user" &&
      subjectId &&
      subjectId !== input.revokedUserId
    ) {
      remainingUserIds.add(subjectId);
    }
    if (subjectType === "group" && subjectId) {
      remainingGroupIds.add(subjectId);
    }
  }
  return { remainingGroupIds, remainingUserIds };
}

async function loadRemainingGroupPoliciesForRevoke(
  env: OrgMutationEnv,
  orgContext: LoadedOrgAndAdminsBundles,
  remainingGroupIds: ReadonlySet<string>,
) {
  const loadedGroupBundles: PrincipalPolicyBundleResponse[] = [];
  const groupPolicies: Array<
    NonNullable<EngineRemoteGroupCommitRematInput["groupPolicies"]>[number]
  > = [];
  for (const groupId of remainingGroupIds) {
    const bundle = await loadGroupPolicyBundle(env, orgContext, groupId);
    loadedGroupBundles.push(bundle);
    groupPolicies.push(await buildRematGroupPolicyRef(bundle));
  }
  const groupSecretKeysByEpochId = await unwrapGroupSecretKeysByEpochId(
    loadedGroupBundles,
    env.unwrapSecretKeys,
  );
  return {
    callerKeys: mergeCallerGroupSecretKeys(env, groupSecretKeysByEpochId),
    groupPolicies,
  };
}

function isStaleContainerMutationError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message.toLowerCase()
      : String(error).toLowerCase();
  return (
    message.includes("manifest head is stale") ||
    message.includes("container_mutation_state_stale") ||
    message.includes("container_manifest_already_exists") ||
    message.includes("container_ancestor_rekeys_required") ||
    message.includes("conflict") ||
    message.includes("409") ||
    message.includes("stale")
  );
}

function normalizePrimaryAckForSchema(rawAck: unknown): unknown {
  if (!isPlainRecord(rawAck)) return rawAck;
  if ("manifestHead" in rawAck) return rawAck;
  const epoch = readRecordField(rawAck, "manifestEpoch");
  const manifestHash = readRecordField(rawAck, "manifestHash");
  if (typeof epoch !== "number" || typeof manifestHash !== "string") {
    return rawAck;
  }
  return {
    ...rawAck,
    manifestHead: { epoch, manifestHash },
  };
}

async function revokeEngineUserContainerGrant(input: {
  readonly containerId: string;
  readonly env: OrgMutationEnv;
  readonly orgContext: LoadedOrgAndAdminsBundles;
  readonly subjectId: string;
}): ReturnType<Organizations["revokeGrant"]> {
  const { containerId, env, orgContext, subjectId } = input;
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const projections = await runEngineSyncQueryContainerProjections(
      env.client,
      [containerId],
      false,
      attempt > 0 ? { bypassCache: true } : undefined,
    );
    const entry = projections.find(
      (item) => item.containerId === containerId && item.kind === "projection",
    );
    if (entry?.kind !== "projection") {
      throw new Error("Container projection is unavailable for revocation");
    }
    const { remainingGroupIds, remainingUserIds } =
      collectRemainingUserGrantSubjects({
        adminGroupId: orgContext.descriptor.adminGroupId,
        projection: entry.projection,
        revokedUserId: subjectId,
        selfUserId: env.userId,
      });
    const userTargets = mapRematUserTargets(
      await resolveTargetsForUsers(env, Array.from(remainingUserIds)),
    );
    const { callerKeys, groupPolicies } =
      await loadRemainingGroupPoliciesForRevoke(
        env,
        orgContext,
        remainingGroupIds,
      );
    try {
      const revoked = await runEngineRemoteContainerMutation(env.client, {
        author: env.credentials.author,
        callerKeys,
        claimToken: generateEngineClaimToken(),
        groupPolicies,
        operation: "revoke",
        projection: entry.projection,
        signerPublicKeys: buildSignerPublicKeysForRemat(
          env,
          orgContext.signers,
        ),
        subjectId,
        subjectType: "user",
        userTargets,
      });
      await reconcileAfterOrgMutation(env, false);
      return ContainerMutationResponseSchema.parse(
        normalizePrimaryAckForSchema(readRecordField(revoked, "primaryAck")),
      );
    } catch (error) {
      if (attempt + 1 < maxAttempts && isStaleContainerMutationError(error)) {
        env.targetCache.clear();
        continue;
      }
      throw error;
    }
  }
  throw new Error("Container revocation exceeded stale retry attempts");
}

async function buildRevokeGroupGrantPolicies(input: {
  readonly adminIds: ReadonlyArray<string>;
  readonly containerId: string;
  readonly env: OrgMutationEnv;
  readonly groupBundle: PrincipalPolicyBundleResponse;
  readonly groupId: string;
  readonly isAdminsGroup: boolean;
  readonly memberIds: ReadonlyArray<string>;
  readonly orgContext: LoadedOrgAndAdminsBundles;
}) {
  const {
    adminIds,
    containerId,
    env,
    groupBundle,
    groupId,
    isAdminsGroup,
    memberIds,
    orgContext,
  } = input;
  const {
    adminsBundle,
    adminsExternalAuthority,
    descriptor,
    orgBundle,
    signers,
  } = orgContext;
  const adminsHead = policyHeadFromBundle(adminsBundle);
  const nextGrants = groupBundle.currentGrants.filter(
    (g) => g.containerId !== containerId,
  );
  const groupPolicy = await buildEngineRotatedGroupPolicy({
    current: groupBundle,
    externalAuthority: isAdminsGroup
      ? null
      : externalAuthorityForGroupMutation(
          groupBundle.currentProjection,
          env.userId,
          adminsHead,
        ),
    nextGrants,
    nextProjection: groupBundle.currentProjection,
    nextTargets: resolveCachedTargets(env, memberIds),
    signer: env.signer,
  });
  const nextGroupHead = await policyHeadFromRequest(groupPolicy);
  const organizationPolicy = await buildEngineOrgDirectorySuccessor({
    adminProjection: adminsBundle.currentProjection,
    adminTargets: resolveCachedTargets(env, adminIds),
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
    retirementPin: {
      organizationId: env.organizationId,
      policyStateHash: nextGroupHead.stateHash,
      principalId: groupId,
    },
    revokedContainerId: containerId,
    signers,
  });
  return { groupPolicy, organizationPolicy, rematerialize };
}

async function revokeEngineGroupContainerGrant(input: {
  readonly containerId: string;
  readonly env: OrgMutationEnv;
  readonly groupId: string;
  readonly orgContext: LoadedOrgAndAdminsBundles;
}): ReturnType<Organizations["revokeGrant"]> {
  const { containerId, env, groupId } = input;
  const maxAttempts = 4;
  let orgContext = input.orgContext;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      env.targetCache.clear();
      orgContext = await loadOrgAndAdminsBundles(env);
    }
    const isAdminsGroup = groupId === orgContext.descriptor.adminGroupId;
    const groupBundle = await loadGroupPolicyBundle(env, orgContext, groupId);
    const memberIds = groupBundle.currentProjection.map((m) => m.userId);
    const adminIds = orgContext.adminsBundle.currentProjection.map(
      (m) => m.userId,
    );
    await resolveTargetsForUsers(env, [...memberIds, ...adminIds]);
    const { groupPolicy, organizationPolicy, rematerialize } =
      await buildRevokeGroupGrantPolicies({
        adminIds,
        containerId,
        env,
        groupBundle,
        groupId,
        isAdminsGroup,
        memberIds,
        orgContext,
      });
    try {
      const outcome = await runEngineRemoteOrgWorkflow(env.client, {
        ...buildOrgJournalSubmissionBase(env, groupId),
        operation: "removeUserFromGroup",
        ...(rematerialize ? { rematerialize } : {}),
        request: { groupPolicy, organizationPolicy },
      });
      const response = assertJournalCommitted(
        outcome,
        "Container grant revocation failed",
      );
      await reconcileAfterOrgMutation(
        env,
        readRecordField(outcome, "readModelApplied") === true,
      );
      return PrincipalPolicyMutationResponseSchema.parse(
        readRecordField(response, "groupPolicy"),
      );
    } catch (error) {
      if (attempt + 1 < maxAttempts && isStaleContainerMutationError(error)) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Group container grant revocation exceeded retry attempts");
}

export async function revokeEngineOrganizationGrant(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly grant: Pick<
    OrganizationContainerGrant,
    "containerId" | "subjectId" | "subjectType"
  >;
  readonly tearleads: Tearleads;
}): ReturnType<Organizations["revokeGrant"]> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  const orgContext = await loadOrgAndAdminsBundles(env);
  if (input.grant.subjectType === "user") {
    return revokeEngineUserContainerGrant({
      containerId: input.grant.containerId,
      env,
      orgContext,
      subjectId: input.grant.subjectId,
    });
  }
  return revokeEngineGroupContainerGrant({
    containerId: input.grant.containerId,
    env,
    groupId: input.grant.subjectId,
    orgContext,
  });
}
