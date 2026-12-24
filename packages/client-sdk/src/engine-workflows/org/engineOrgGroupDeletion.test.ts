import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import * as syncCredentials from "../engineLiveSyncCredentials";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { deleteEngineOrganizationGroup } from "./engineOrgGroupLifecycle";
import * as mutationEnv from "./engineOrgMutationEnv";

afterEach(() => {
  mock.restore();
});

const AUTHOR = { organizationId: "org-1", signerUserId: "user-alice" };
const DIRECTORY = {
  containerMutations: [],
  createdAt: "2026-05-20T12:00:00.000Z",
  head: {
    keyEpoch: 1,
    keyFingerprint: "organization-fp",
    principalId: "org-1",
    principalType: "organization" as const,
    stateHash: "state-hash-3",
    version: 3,
  },
};

/** Deletes a group with an engine that answers `outcome`. */
async function deleteGroup(outcome: Readonly<Record<string, unknown>>) {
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
  ).mockResolvedValue({ directory: [], groups: [] } as never);
  const asked = spyOn(
    remoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue(outcome);
  const result = await deleteEngineOrganizationGroup({
    apiBaseUrl: "https://api.example.test",
    client: env.client,
    groupId: "group-1",
    tearleads: {} as Tearleads,
  });
  return {
    asked: asked.mock.calls.map(([, input]) => input),
    readModelApplied: reconciled.mock.calls.map(([, applied]) => applied),
    result,
  };
}

test("to delete a group, the page names only the group", async () => {
  const { asked, readModelApplied, result } = await deleteGroup({
    groupHead: null,
    outcome: "committed",
    readModelApplied: true,
    response: { organizationPolicy: DIRECTORY },
  });
  expect(asked).toEqual([
    {
      author: AUTHOR,
      groupId: "group-1",
      operation: "deleteGroup",
      readModelCursor: "cursor-1",
      scope: {},
    },
  ] as never);
  expect(readModelApplied).toEqual([true]);
  expect(result.organizationPolicy?.head.version).toBe(3);
});

test("a group that is gone already counts as deleted", async () => {
  const { readModelApplied, result } = await deleteGroup({
    outcome: "already_so",
  });
  // The list of groups on this device may still show it.
  expect(readModelApplied).toEqual([false]);
  expect(result).toEqual({
    deleted: true,
    groupId: "group-1",
    organizationId: "org-1",
    organizationPolicy: null,
  });
});
