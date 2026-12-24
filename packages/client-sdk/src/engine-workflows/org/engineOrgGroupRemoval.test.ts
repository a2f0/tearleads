import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { GroupShareNameMismatchError } from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import * as syncCredentials from "../engineLiveSyncCredentials";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { removeEngineUserFromGroup } from "./engineOrgGroupMembership";
import * as mutationEnv from "./engineOrgMutationEnv";

afterEach(() => {
  mock.restore();
});

const AUTHOR = { organizationId: "org-1", signerUserId: "user-alice" };
const LISTED = { directory: [], groups: [] };
const GROUP_POLICY = {
  createdAt: "2026-05-20T12:00:00.000Z",
  head: {
    keyEpoch: 2,
    keyFingerprint: "group-fp",
    principalId: "group-1",
    principalType: "group" as const,
    stateHash: "state-hash-3",
    version: 3,
  },
};

/** Removes Bob from a group with an engine that answers `outcome`. */
async function removeBob(outcome: Readonly<Record<string, unknown>>) {
  const env = {
    client: {} as EngineClient,
    credentials: { author: AUTHOR },
    journalScope: {},
    organizationId: "org-1",
    readModelCursor: "cursor-1",
  } as unknown as mutationEnv.OrgMutationEnv;
  spyOn(syncCredentials, "installMissingSyncCredentials").mockResolvedValue();
  spyOn(mutationEnv, "prepareOrgMutationEnv").mockResolvedValue(env);
  const reconciled = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockResolvedValue(LISTED as never);
  const asked = spyOn(
    remoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue(outcome);
  const result = await removeEngineUserFromGroup({
    apiBaseUrl: "https://api.example.test",
    client: env.client,
    expectedGroupName: "Editors",
    groupId: "group-1",
    removedUserId: "user-bob",
    tearleads: {} as Tearleads,
  });
  return {
    asked: asked.mock.calls.map(([, input]) => input),
    readModelApplied: reconciled.mock.calls.map(([, applied]) => applied),
    result,
  };
}

test("to remove a person, the page names the person and the group", async () => {
  const { asked, readModelApplied, result } = await removeBob({
    groupHead: null,
    outcome: "committed",
    readModelApplied: true,
    response: { groupPolicy: GROUP_POLICY },
  });
  expect(asked).toEqual([
    {
      author: AUTHOR,
      chosenGroupName: "Editors",
      groupId: "group-1",
      operation: "removeUserFromGroup",
      readModelCursor: "cursor-1",
      scope: {},
      userId: "user-bob",
    },
  ] as never);
  expect(readModelApplied).toEqual([true]);
  expect(result.receipt?.head.version).toBe(3);
});

test("a person who has left already counts as removed", async () => {
  const { readModelApplied, result } = await removeBob({
    outcome: "already_so",
  });
  // The list of members on this device may still show them.
  expect(readModelApplied).toEqual([false]);
  expect(result).toEqual({
    directoryAndGroups: LISTED,
    receipt: null,
  } as never);
});

test("nobody is removed from a group of another name", async () => {
  await expect(
    removeBob({ outcome: "other_group_name" }),
  ).rejects.toBeInstanceOf(GroupShareNameMismatchError);
});
