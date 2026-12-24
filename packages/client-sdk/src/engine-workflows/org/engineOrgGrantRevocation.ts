import {
  ContainerMutationResponseSchema,
  PrincipalPolicyMutationResponseSchema,
} from "@tearleads/validators/response";
import type { OrganizationContainerGrant, Organizations } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { installMissingSyncCredentials } from "../engineLiveSyncCredentials";
import {
  EngineRemoteWorkflowError,
  isPlainRecord,
  readRecordField,
} from "../engineRemoteWorkflow";
import { runEngineRemoteContainerMutation } from "./engineContainerRemoteWorkflow";
import { runEngineGroupChange } from "./engineOrgGroupCommit";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
} from "./engineOrgMutationEnv";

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

/** The engine reads the group, its people and folders, and signs. */
async function revokeEngineGroupContainerGrant(input: {
  readonly containerId: string;
  readonly env: OrgMutationEnv;
  readonly groupId: string;
}): ReturnType<Organizations["revokeGrant"]> {
  const { containerId, env, groupId } = input;
  await installMissingSyncCredentials(env.client, env.credentials);
  const committed = await runEngineGroupChange(
    env.client,
    {
      author: env.credentials.author,
      containerId,
      groupId,
      operation: "revokeGrant",
      ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
      scope: env.journalScope,
    },
    "Container grant revocation failed",
  );
  await reconcileAfterGrantRevocation(
    env,
    committed?.readModelApplied === true,
  );
  if (!committed) return null;
  return parseCommittedReceipt("revokeGrant", () =>
    PrincipalPolicyMutationResponseSchema.parse(
      readRecordField(committed.response, "groupPolicy"),
    ),
  );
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
