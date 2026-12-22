import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
  UnreadablePrincipalMutationError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import { EngineLostError } from "../../sqlite/engine-worker/engineLostError";
import type { Tearleads } from "../../Tearleads";
import { EngineRemoteWorkflowError } from "../engineRemoteWorkflowError";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import * as containerWorkflow from "./engineContainerRemoteWorkflow";
import * as containerRemat from "./engineOrgContainerRemat";
import { revokeEngineOrganizationGrant } from "./engineOrgGrantRevocation";
import * as groupCommit from "./engineOrgGroupCommit";
import * as mutationEnv from "./engineOrgMutationEnv";
import * as policyLoading from "./engineOrgPolicyLoading";

afterEach(() => {
  mock.restore();
});

const VALID_CONTAINER_ACK = {
  bundleDigest: "a".repeat(64),
  containerId: "container-1",
  containerKek: {
    containerKeyEpoch: 2,
    containerKeyEpochId: "epoch-2",
    keyEpochHash: "epoch-hash-2",
    keyringHash: "keyring-hash-2",
    keyTargetHash: "target-hash-2",
    parentContainerKeyEpochId: "epoch-1",
  },
  createdAt: "2026-05-20T12:00:00.000Z",
  eventHash: "event-hash-2",
  manifestHead: { epoch: 2, manifestHash: "manifest-hash-2" },
  organizationId: "org-1",
  parentId: null,
  updatedAt: "2026-05-20T12:00:00.000Z",
};

const VALID_GROUP_POLICY_ACK = {
  containerMutations: [VALID_CONTAINER_ACK],
  createdAt: "2026-05-20T12:00:00.000Z",
  head: {
    keyEpoch: 2,
    keyFingerprint: "group-fp",
    principalId: "group-1",
    principalType: "group" as const,
    stateHash: "state-hash-2",
    version: 2,
  },
};

function setupEnv(directGrants: ReadonlyArray<unknown> = []) {
  const logged: Array<[string | Error, unknown]> = [];
  const tearleads = {
    logError: (message: string | Error, cause?: unknown) => {
      logged.push([message, cause]);
    },
  } as unknown as Tearleads;
  const env = {
    apiBaseUrl: "https://api.example.test",
    callerKeys: {},
    client: {} as EngineClient,
    credentials: { author: {} },
    journalScope: {},
    organizationId: "org-1",
    readModel: { directoryUsers: [] },
    readModelCursor: "cursor-1",
    rootSigningFingerprint: "sig-alice",
    rootSigningPublicKeyBase64: null,
    signer: {},
    targetCache: new Map(),
    tearleads,
    userId: "user-alice",
  } as unknown as mutationEnv.OrgMutationEnv;
  const orgContext = {
    adminsBundle: { currentProjection: [{ userId: "user-alice" }] },
    descriptor: {
      adminGroupId: "group-admins",
      memberGroupId: "group-members",
    },
    signers: new Map(),
  } as unknown as policyLoading.LoadedOrgAndAdminsBundles;
  const groupBundle = {
    currentProjection: [{ userId: "user-bob" }],
  } as unknown as Awaited<
    ReturnType<typeof policyLoading.loadGroupPolicyBundle>
  >;

  spyOn(mutationEnv, "prepareOrgMutationEnv").mockResolvedValue(env);
  spyOn(mutationEnv, "resolveTargetsForUsers").mockResolvedValue([]);
  spyOn(policyLoading, "loadOrgAndAdminsBundles").mockResolvedValue(orgContext);
  spyOn(policyLoading, "loadGroupPolicyBundle").mockResolvedValue(groupBundle);
  spyOn(containerRemat, "buildRematGroupPolicyRef").mockReturnValue(
    {} as ReturnType<typeof containerRemat.buildRematGroupPolicyRef>,
  );
  spyOn(containerRemat, "buildSignerPublicKeysForRemat").mockReturnValue([]);
  spyOn(containerRemat, "mapRematUserTargets").mockReturnValue([]);
  spyOn(
    containerWorkflow,
    "runEngineSyncQueryContainerProjections",
  ).mockResolvedValue([
    {
      containerId: "container-1",
      kind: "projection",
      metadataDocument: null,
      metadataDocumentFailure: null,
      projection: { path: [{ state: { directGrants } }] },
    },
  ]);

  return {
    logged,
    revoke: (subjectType: "group" | "user") =>
      revokeEngineOrganizationGrant({
        apiBaseUrl: "https://api.example.test",
        client: {} as EngineClient,
        grant: {
          containerId: "container-1",
          subjectId: subjectType === "user" ? "user-bob" : "group-1",
          subjectType,
        },
        tearleads,
      }),
  };
}

test("user grant revoke loads who the members are before it asks for the others in the folder", async () => {
  const { revoke } = setupEnv([
    { accessLevel: "read", subjectId: "user-bob", subjectType: "user" },
    { accessLevel: "read", subjectId: "user-carol", subjectType: "user" },
  ]);
  const order: string[] = [];
  spyOn(policyLoading, "loadGroupPolicyBundle").mockImplementation(
    async (_env, _context, groupId) => {
      order.push(groupId);
      return {} as Awaited<
        ReturnType<typeof policyLoading.loadGroupPolicyBundle>
      >;
    },
  );
  spyOn(mutationEnv, "resolveTargetsForUsers").mockImplementation(
    async (_env, userIds, wanted) => {
      order.push(`${wanted}: ${[...userIds].sort().join(", ")}`);
      return [];
    },
  );
  spyOn(
    containerWorkflow,
    "runEngineRemoteContainerMutation",
  ).mockResolvedValue({ primaryAck: VALID_CONTAINER_ACK });
  spyOn(mutationEnv, "reconcileAfterOrgMutation").mockResolvedValue(null);

  await revoke("user");
  expect(order.slice(0, 2)).toEqual([
    "group-members",
    "known: user-alice, user-carol",
  ]);
});

for (const ambiguousError of [
  new EngineRemoteWorkflowError("HTTP 409 conflict stale", {
    operation: "revoke",
    serverMayHaveCommitted: true,
    status: 503,
  }),
  new WorkflowTimeoutError("revoke stale 409 conflict", 30_000),
  new EngineLostError("engine lost during 409 conflict stale"),
]) {
  test(`user grant revoke does not retry ambiguous ${ambiguousError.name} even with stale/conflict wording`, async () => {
    const { revoke } = setupEnv();
    const mutate = spyOn(
      containerWorkflow,
      "runEngineRemoteContainerMutation",
    ).mockRejectedValue(ambiguousError);
    spyOn(mutationEnv, "reconcileAfterOrgMutation").mockResolvedValue(null);

    await expect(revoke("user")).rejects.toBe(ambiguousError);
    expect(mutate).toHaveBeenCalledTimes(1);
  });
}

test("user grant revoke retries definite stale 409 errors and resolves even if post-commit reconcile fails", async () => {
  const { logged, revoke } = setupEnv();
  let calls = 0;
  const mutate = spyOn(
    containerWorkflow,
    "runEngineRemoteContainerMutation",
  ).mockImplementation(async () => {
    calls += 1;
    if (calls === 1) {
      throw new EngineRemoteWorkflowError("409 manifest head is stale", {
        operation: "revoke",
        serverMayHaveCommitted: false,
        status: 409,
      });
    }
    return { primaryAck: VALID_CONTAINER_ACK };
  });
  const reconcileFailure = new Error("read-model sync offline");
  const reconcile = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockRejectedValue(reconcileFailure);

  const result = await revoke("user");
  expect(result).toEqual(VALID_CONTAINER_ACK);
  expect(mutate).toHaveBeenCalledTimes(2);
  expect(reconcile).toHaveBeenCalledTimes(1);
  expect(logged).toEqual([
    [
      "Failed to refresh organization read model after grant revocation",
      reconcileFailure,
    ],
  ]);
});

test("user grant revoke reconciles, does not retry, and marks outcome ambiguous when receipt parsing fails", async () => {
  const { revoke } = setupEnv();
  const mutate = spyOn(
    containerWorkflow,
    "runEngineRemoteContainerMutation",
  ).mockResolvedValue({ primaryAck: { manifestHead: "stale-409-conflict" } });
  const reconcile = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockResolvedValue(null);

  const caught = await revoke("user").catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(EngineRemoteWorkflowError);
  expect((caught as EngineRemoteWorkflowError).serverMayHaveCommitted).toBe(
    true,
  );
  expect(mutate).toHaveBeenCalledTimes(1);
  expect(reconcile).toHaveBeenCalledTimes(1);
});

test("group grant revoke suppresses retries on ambiguous and journal errors and resolves when post-commit reconcile fails", async () => {
  const { logged, revoke } = setupEnv();
  const commit = spyOn(groupCommit, "commitEngineGroupChange");

  for (const nonRetryable of [
    new EngineRemoteWorkflowError("409 conflict stale", {
      operation: "revokeGrant",
      serverMayHaveCommitted: true,
      status: 503,
    }),
    new PendingPrincipalMutationError(),
    new PrincipalMutationOutcomeUnknownError(),
    new UnreadablePrincipalMutationError("rec-1", "format"),
  ]) {
    commit.mockReset();
    commit.mockRejectedValue(nonRetryable);
    await expect(revoke("group")).rejects.toBe(nonRetryable);
    expect(commit).toHaveBeenCalledTimes(1);
  }

  commit.mockReset();
  commit.mockResolvedValue({
    groupHead: null,
    readModelApplied: false,
    response: { groupPolicy: VALID_GROUP_POLICY_ACK },
  });
  const reconcileFailure = new Error("read-model refresh failed");
  const reconcile = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockRejectedValue(reconcileFailure);

  const result = await revoke("group");
  expect(result).toEqual(VALID_GROUP_POLICY_ACK);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(reconcile).toHaveBeenCalledTimes(1);
  expect(logged).toEqual([
    [
      "Failed to refresh organization read model after grant revocation",
      reconcileFailure,
    ],
  ]);
});
