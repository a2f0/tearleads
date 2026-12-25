import { PrincipalPolicyMutationResponseSchema } from "@tearleads/validators/response";
import type {
  OrganizationDirectoryAndGroups,
  OrganizationGroupSummary,
  Organizations,
} from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import {
  isPlainRecord,
  readNonEmptyString,
  readRecordField,
} from "../engineRemoteWorkflow";
import { cacheEngineCustomGroupName } from "./engineGroupNameHydration";
import { changeEngineGroup } from "./engineOrgGroupCommit";
import {
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
} from "./engineOrgMutationEnv";

function readGroupCreatedAt(
  response: Readonly<Record<string, unknown>>,
): string {
  const rawGroup = readRecordField(response, "group");
  const createdAt = isPlainRecord(rawGroup)
    ? readNonEmptyString(readRecordField(rawGroup, "createdAt"))
    : null;
  return createdAt ?? new Date().toISOString();
}

/**
 * The engine reads the groups, seals the name for the members, and signs. It refuses a name
 * that another group has.
 */
export async function createEngineOrganizationGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly name: string;
  readonly tearleads: Tearleads;
}): Promise<
  OrganizationGroupSummary & {
    readonly directoryAndGroups:
      | OrganizationDirectoryAndGroups
      | null
      | undefined;
  }
> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  const groupId = crypto.randomUUID();
  const failureMessage = "Group could not be created";
  const created = await changeEngineGroup(
    env,
    { groupId, name: input.name, operation: "createGroup" },
    failureMessage,
  );
  if (!created?.groupHead) throw new Error(failureMessage);
  const { groupHead, readModelApplied, response } = created;
  const trimmedName = input.name.trim();
  cacheEngineCustomGroupName(
    env.client,
    groupId,
    groupHead.stateHash,
    trimmedName,
  );
  const directoryAndGroups = await reconcileAfterOrgMutation(
    env,
    readModelApplied,
  );
  return {
    createdAt: readGroupCreatedAt(response),
    currentState: {
      keyEpoch: groupHead.keyEpoch,
      keyFingerprint: groupHead.keyFingerprint,
      memberCount: 0,
      stateHash: groupHead.stateHash,
      version: groupHead.version,
    },
    directoryAndGroups,
    groupId,
    isBuiltin: false,
    name: trimmedName,
    nameUnreadable: false,
    organizationId: env.organizationId,
  };
}

/** The engine reads the directory and signs. The page only names the group. */
export async function deleteEngineOrganizationGroup(input: {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  readonly groupId: string;
  readonly tearleads: Tearleads;
}): ReturnType<Organizations["deleteGroup"]> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  const committed = await changeEngineGroup(
    env,
    { groupId: input.groupId, operation: "deleteGroup" },
    "Group could not be deleted",
  );
  await reconcileAfterOrgMutation(env, committed?.readModelApplied === true);
  return {
    deleted: true,
    groupId: input.groupId,
    organizationId: env.organizationId,
    organizationPolicy: committed
      ? PrincipalPolicyMutationResponseSchema.parse(
          readRecordField(committed.response, "organizationPolicy"),
        )
      : null,
  };
}
