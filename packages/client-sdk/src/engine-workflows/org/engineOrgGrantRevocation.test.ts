import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
  UnreadablePrincipalMutationError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import { EngineLostError } from "../../sqlite/engine-worker/engineLostError";
import type { Tearleads } from "../../Tearleads";
import * as syncCredentials from "../engineLiveSyncCredentials";
import { EngineRemoteWorkflowError } from "../engineRemoteWorkflowError";
import { WorkflowTimeoutError } from "../engineWorkflowTimeout";
import * as containerWorkflow from "./engineContainerRemoteWorkflow";
import { revokeEngineOrganizationGrant } from "./engineOrgGrantRevocation";
import * as groupCommit from "./engineOrgGroupCommit";
import * as mutationEnv from "./engineOrgMutationEnv";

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

const AUTHOR = { organizationId: "org-1", signerUserId: "user-alice" };

function setupEnv() {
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
    credentials: { author: AUTHOR },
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

  spyOn(syncCredentials, "installMissingSyncCredentials").mockResolvedValue();
  spyOn(mutationEnv, "prepareOrgMutationEnv").mockResolvedValue(env);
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

test("a user's revoke names only the folder and the user", async () => {
  const { revoke } = setupEnv();
  const mutate = spyOn(
    containerWorkflow,
    "runEngineRemoteContainerMutation",
  ).mockImplementation(async () => {
    // The engine signs it, so it needs the keys before.
    expect(syncCredentials.installMissingSyncCredentials).toHaveBeenCalledTimes(
      1,
    );
    return { primaryAck: VALID_CONTAINER_ACK };
  });
  spyOn(mutationEnv, "reconcileAfterOrgMutation").mockResolvedValue(null);

  expect(await revoke("user")).toEqual(VALID_CONTAINER_ACK);
  expect(mutate.mock.calls.map(([, input]) => input)).toEqual([
    {
      author: AUTHOR,
      containerId: "container-1",
      operation: "revoke",
      subjectId: "user-bob",
    },
  ] as never);
});

test("a user who has lost the folder already leaves nothing to report", async () => {
  const { revoke } = setupEnv();
  spyOn(
    containerWorkflow,
    "runEngineRemoteContainerMutation",
  ).mockResolvedValue({ outcome: "already_so" });
  const reconcile = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockResolvedValue(null);

  expect(await revoke("user")).toBeNull();
  // The list that the page shows is older than that.
  expect(reconcile).toHaveBeenCalledTimes(1);
});

for (const failure of [
  new EngineRemoteWorkflowError("HTTP 409 conflict stale", {
    operation: "revoke",
    serverMayHaveCommitted: true,
    status: 503,
  }),
  new EngineRemoteWorkflowError("409 manifest head is stale", {
    operation: "revoke",
    serverMayHaveCommitted: false,
    status: 409,
  }),
  new WorkflowTimeoutError("revoke stale 409 conflict", 30_000),
  new EngineLostError("engine lost during 409 conflict stale"),
]) {
  test(`a user's revoke leaves another try to the engine: ${failure.message}`, async () => {
    const { revoke } = setupEnv();
    const mutate = spyOn(
      containerWorkflow,
      "runEngineRemoteContainerMutation",
    ).mockRejectedValue(failure);
    spyOn(mutationEnv, "reconcileAfterOrgMutation").mockResolvedValue(null);

    await expect(revoke("user")).rejects.toBe(failure);
    expect(mutate).toHaveBeenCalledTimes(1);
  });
}

test("a user's revoke resolves even if post-commit reconcile fails", async () => {
  const { logged, revoke } = setupEnv();
  const mutate = spyOn(
    containerWorkflow,
    "runEngineRemoteContainerMutation",
  ).mockResolvedValue({ primaryAck: VALID_CONTAINER_ACK });
  const reconcileFailure = new Error("read-model sync offline");
  const reconcile = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockRejectedValue(reconcileFailure);

  const result = await revoke("user");
  expect(result).toEqual(VALID_CONTAINER_ACK);
  expect(mutate).toHaveBeenCalledTimes(1);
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

test("a group's revoke names only the folder and the group", async () => {
  const { revoke } = setupEnv();
  const change = spyOn(groupCommit, "runEngineGroupChange").mockImplementation(
    async () => {
      // The engine signs it, so it needs the keys before.
      expect(
        syncCredentials.installMissingSyncCredentials,
      ).toHaveBeenCalledTimes(1);
      return null;
    },
  );
  const reconcile = spyOn(
    mutationEnv,
    "reconcileAfterOrgMutation",
  ).mockResolvedValue(null);

  // The group has lost the folder already.
  expect(await revoke("group")).toBeNull();
  expect(change.mock.calls.map(([, input]) => input)).toEqual([
    {
      author: AUTHOR,
      containerId: "container-1",
      groupId: "group-1",
      operation: "revokeGrant",
      readModelCursor: "cursor-1",
      scope: {},
    },
  ] as never);
  // The list that the page shows is older than that.
  expect(reconcile.mock.calls.map(([, isApplied]) => isApplied)).toEqual([
    false,
  ]);
});

test("a group's revoke leaves another try to the engine, and resolves even if post-commit reconcile fails", async () => {
  const { logged, revoke } = setupEnv();
  const commit = spyOn(groupCommit, "runEngineGroupChange");

  for (const failure of [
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
    commit.mockRejectedValue(failure);
    await expect(revoke("group")).rejects.toBe(failure);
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
