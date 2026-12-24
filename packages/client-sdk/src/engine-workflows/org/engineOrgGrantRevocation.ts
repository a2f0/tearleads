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
import { installMissingSyncCredentials } from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readRecordField,
} from "../engineRemoteWorkflow";
import { isRemoteWorkflowOutcomeAmbiguous } from "../engineRemoteWorkflowError";
import { runEngineRemoteContainerMutation } from "./engineContainerRemoteWorkflow";
import { commitEngineGroupChange } from "./engineOrgGroupCommit";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
  resolveTargetsForUsers,
} from "./engineOrgMutationEnv";
import {
  loadGroupPolicyBundle,
  loadOrgAndAdminsBundles,
} from "./engineOrgPolicyLoading";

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

/** The engine reads the folder, signs, and starts over if somebody else was faster. */
async function revokeEngineUserContainerGrant(input: {
  readonly containerId: string;
  readonly env: OrgMutationEnv;
  readonly subjectId: string;
}): ReturnType<Organizations["revokeGrant"]> {
  const { containerId, env, subjectId } = input;
  await installMissingSyncCredentials(env.client, env.credentials);
  const revoked = await runEngineRemoteContainerMutation(env.client, {
    author: env.credentials.author,
    containerId,
    operation: "revoke",
    subjectId,
  });
  await reconcileAfterGrantRevocation(env, false);
  if (readRecordField(revoked, "outcome") === "already_so") return null;
  return parseCommittedReceipt("revoke", () =>
    ContainerMutationResponseSchema.parse(
      normalizePrimaryAckForSchema(readRecordField(revoked, "primaryAck")),
    ),
  );
}

async function revokeEngineGroupContainerGrant(input: {
  readonly containerId: string;
  readonly env: OrgMutationEnv;
  readonly groupId: string;
}): ReturnType<Organizations["revokeGrant"]> {
  const { containerId, env, groupId } = input;
  const maxAttempts = 4;
  let orgContext = await loadOrgAndAdminsBundles(env);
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
  if (input.grant.subjectType === "user") {
    return revokeEngineUserContainerGrant({
      containerId: input.grant.containerId,
      env,
      subjectId: input.grant.subjectId,
    });
  }
  return revokeEngineGroupContainerGrant({
    containerId: input.grant.containerId,
    env,
    groupId: input.grant.subjectId,
  });
}
