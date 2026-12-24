import { PrincipalPolicyMutationResponseSchema } from "@tearleads/validators/response";
import type { OrganizationGroupMutationResult } from "../../client";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import { installMissingSyncCredentials } from "../engineLiveSyncCredentials";
import { readRecordField } from "../engineRemoteWorkflow";
import { runEngineGroupChange } from "./engineOrgGroupCommit";
import {
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
} from "./engineOrgMutationEnv";

interface GroupMembershipInput {
  readonly apiBaseUrl: string;
  readonly client: EngineClient;
  /** The name by which the user chose the group. */
  readonly expectedGroupName: string;
  readonly groupId: string;
  readonly tearleads: Tearleads;
}

/**
 * Changes who is in a group. The engine reads the group and everybody who gets a key, and
 * changes nothing if the group is not called `expectedGroupName`.
 */
async function changeMembership(
  input: GroupMembershipInput,
  change: {
    readonly operation: "addUserToGroup" | "removeUserFromGroup";
    readonly userId: string;
  },
): Promise<OrganizationGroupMutationResult> {
  const env = await prepareOrgMutationEnv(
    input.client,
    input.tearleads,
    input.apiBaseUrl,
  );
  await installMissingSyncCredentials(env.client, env.credentials);
  const changed = await runEngineGroupChange(
    env.client,
    {
      ...change,
      author: env.credentials.author,
      chosenGroupName: input.expectedGroupName,
      groupId: input.groupId,
      ...(env.readModelCursor ? { readModelCursor: env.readModelCursor } : {}),
      scope: env.journalScope,
    },
    "Group membership update failed",
  );
  return {
    directoryAndGroups: await reconcileAfterOrgMutation(
      env,
      changed?.readModelApplied === true,
    ),
    receipt: changed
      ? PrincipalPolicyMutationResponseSchema.parse(
          readRecordField(changed.response, "groupPolicy"),
        )
      : null,
  };
}

/**
 * Lets a person into a group, and into the organization if need be. The engine refuses
 * anybody whom this user has not verified, and for whom no member vouches.
 */
export async function addEngineUserToGroup({
  targetUserId,
  ...input
}: GroupMembershipInput & {
  readonly targetUserId: string;
}): Promise<OrganizationGroupMutationResult> {
  return changeMembership(input, {
    operation: "addUserToGroup",
    userId: targetUserId,
  });
}

export async function removeEngineUserFromGroup({
  removedUserId,
  ...input
}: GroupMembershipInput & {
  readonly removedUserId: string;
}): Promise<OrganizationGroupMutationResult> {
  return changeMembership(input, {
    operation: "removeUserFromGroup",
    userId: removedUserId,
  });
}
