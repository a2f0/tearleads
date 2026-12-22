import {
  ContainerMutationResponseSchema,
  PrincipalPolicyMutationResponseSchema,
} from "@tearleads/validators/response";
import type { OrganizationContainerGrant, Organizations } from "../../client";
import {
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
  UnreadablePrincipalMutationError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  EngineRemoteWorkflowError,
  generateEngineClaimToken,
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "../engineRemoteWorkflow";
import { isRemoteWorkflowOutcomeAmbiguous } from "../engineRemoteWorkflowError";
import {
  runEngineRemoteContainerMutation,
  runEngineSyncQueryContainerProjections,
} from "./engineContainerRemoteWorkflow";
import {
  buildRematGroupPolicyRef,
  buildSignerPublicKeysForRemat,
  mapRematUserTargets,
} from "./engineOrgContainerRemat";
import { commitEngineGroupChange } from "./engineOrgGroupCommit";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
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
  const groupPolicies: Array<ReturnType<typeof buildRematGroupPolicyRef>> = [];
  for (const groupId of remainingGroupIds) {
    groupPolicies.push(
      buildRematGroupPolicyRef(
        await loadGroupPolicyBundle(env, orgContext, groupId),
      ),
    );
  }
  return groupPolicies;
}

function isStaleContainerMutationError(error: unknown): boolean {
  if (
    isRemoteWorkflowOutcomeAmbiguous(error) ||
    error instanceof PendingPrincipalMutationError ||
    error instanceof PrincipalMutationOutcomeUnknownError ||
    error instanceof UnreadablePrincipalMutationError
  ) {
    return false;
  }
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

function parseCommittedReceipt<T>(operation: string, parse: () => T): T {
  try {
    return parse();
  } catch (error) {
    throw new EngineRemoteWorkflowError(
      error instanceof Error ? error.message : String(error),
      { operation, serverMayHaveCommitted: true },
    );
  }
}

async function reconcileAfterGrantRevocation(
  env: OrgMutationEnv,
  readModelApplied: boolean,
): Promise<void> {
  try {
    await reconcileAfterOrgMutation(env, readModelApplied);
  } catch (error: unknown) {
    // The server already committed the revocation and returned its signed
    // receipt; preserve that success rather than retrying or reporting that
    // access remains if only the follow-up read-model refresh fails.
    env.tearleads.logError(
      "Failed to refresh organization read model after grant revocation",
      error,
    );
  }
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
      { bypassCache: true },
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
    if (remainingUserIds.size > 1) {
      // Says who the others are whom the folder is shared with.
      const { memberGroupId } = orgContext.descriptor;
      await loadGroupPolicyBundle(env, orgContext, memberGroupId);
    }
    const userTargets = mapRematUserTargets(
      await resolveTargetsForUsers(env, Array.from(remainingUserIds), "known"),
    );
    const groupPolicies = await loadRemainingGroupPoliciesForRevoke(
      env,
      orgContext,
      remainingGroupIds,
    );
    let revoked: Readonly<Record<string, unknown>>;
    try {
      revoked = await runEngineRemoteContainerMutation(env.client, {
        author: env.credentials.author,
        callerKeys: env.callerKeys,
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
    } catch (error) {
      if (attempt + 1 < maxAttempts && isStaleContainerMutationError(error)) {
        env.targetCache.clear();
        continue;
      }
      throw error;
    }
    await reconcileAfterGrantRevocation(env, false);
    return parseCommittedReceipt("revoke", () =>
      ContainerMutationResponseSchema.parse(
        normalizePrimaryAckForSchema(readRecordField(revoked, "primaryAck")),
      ),
    );
  }
  throw new Error("Container revocation exceeded stale retry attempts");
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
    const groupBundle = await loadGroupPolicyBundle(env, orgContext, groupId);
    await resolveTargetsForUsers(
      env,
      [
        ...groupBundle.currentProjection,
        ...orgContext.adminsBundle.currentProjection,
      ].map((m) => m.userId),
    );
    let committed: Awaited<ReturnType<typeof commitEngineGroupChange>>;
    try {
      committed = await commitEngineGroupChange({
        change: { containerId, operation: "revokeGrant" },
        env,
        failureMessage: "Container grant revocation failed",
        groupId,
        loadedGroupIds: [groupId, orgContext.descriptor.adminGroupId],
        orgContext,
        rewritesContainers: true,
      });
    } catch (error) {
      if (attempt + 1 < maxAttempts && isStaleContainerMutationError(error)) {
        continue;
      }
      throw error;
    }
    await reconcileAfterGrantRevocation(env, committed.readModelApplied);
    return parseCommittedReceipt("revokeGrant", () =>
      PrincipalPolicyMutationResponseSchema.parse(
        readRecordField(committed.response, "groupPolicy"),
      ),
    );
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
