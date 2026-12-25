import { spyOn } from "bun:test";
import type { EngineClient } from "../../../src/engine";
import * as syncCredentials from "../../../src/engine-workflows/engineLiveSyncCredentials";
import * as remoteWorkflow from "../../../src/engine-workflows/engineRemoteWorkflow";
import * as mutationEnv from "../../../src/engine-workflows/org/engineOrgMutationEnv";
import type { Tearleads } from "../../../src/Tearleads";

/** What the page names of itself in each change. */
export const GROUP_CHANGE_AUTHOR = {
  author: { organizationId: "org-1", signerUserId: "user-alice" },
  readModelCursor: "cursor-1",
  scope: {},
};

/** The list of the organization that the page reads after a change. */
export const LISTED_AFTER_CHANGE = { directory: [], groups: [] };

/** What the server says of a policy that it has stored in its third version. */
export function storedPolicy(
  principalType: "group" | "organization",
  principalId: string,
) {
  return {
    containerMutations: [],
    createdAt: "2026-05-20T12:00:00.000Z",
    head: {
      keyEpoch: 1,
      keyFingerprint: `${principalId}-fp`,
      principalId,
      principalType,
      stateHash: "state-hash-3",
      version: 3,
    },
  };
}

/**
 * Makes one change to a group with an engine that answers `outcome`. Says what the engine
 * was asked, and whether its answer had brought the list up to date.
 */
export async function changeGroupWith<Result>(
  outcome: Readonly<Record<string, unknown>>,
  change: (page: {
    readonly apiBaseUrl: string;
    readonly client: EngineClient;
    readonly tearleads: Tearleads;
  }) => Promise<Result>,
) {
  const env = {
    client: {} as EngineClient,
    credentials: { author: GROUP_CHANGE_AUTHOR.author },
    journalScope: GROUP_CHANGE_AUTHOR.scope,
    organizationId: "org-1",
    readModelCursor: GROUP_CHANGE_AUTHOR.readModelCursor,
  } as unknown as mutationEnv.OrgMutationEnv;
  spyOn(syncCredentials, "installMissingSyncCredentials").mockResolvedValue();
  spyOn(mutationEnv, "prepareOrgMutationEnv").mockResolvedValue(env);
  const reconciled = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockResolvedValue(LISTED_AFTER_CHANGE as never);
  const asked = spyOn(
    remoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockResolvedValue(outcome);
  const result = await change({
    apiBaseUrl: "https://api.example.test",
    client: env.client,
    tearleads: {} as Tearleads,
  });
  return {
    asked: asked.mock.calls.map(([, input]) => input),
    readModelApplied: reconciled.mock.calls.map(([, applied]) => applied),
    result,
  };
}
