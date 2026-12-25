import { describe, expect, test } from "bun:test";
import {
  API_BASE_URL,
  AUTHOR_RUNTIME,
  CANONICAL_ORIGIN,
  createGroupShareEngine,
  FOLDER_ID,
  GROUP_ID,
  type GroupShareAnswer,
  ORG_ID,
} from "../../../test/helpers/client/groupShareTestEngine";
import type { ContainerContentsStoreRuntime } from "../../client";
import {
  GroupShareNameMismatchError,
  PendingPrincipalMutationError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import { syncedContainerDocumentObjectSyncState } from "../../workflows/container-contents/syncState";
import { createEngineContainerStoreOperations } from "../containers/engineContainerContentsOps";
import { EngineRemoteWorkflowError } from "../engineRemoteWorkflow";
import { shareFailureReason } from "../engineShareFailure";
import { runEngineShareContainerWithGroup } from "./engineContainerShareWorkflow";

function share(client: EngineClient) {
  return runEngineShareContainerWithGroup({
    accessLevel: "write",
    apiBaseUrl: API_BASE_URL,
    client,
    containerId: FOLDER_ID,
    expectedGroupName: "Engineering",
    groupId: GROUP_ID,
    organizationId: ORG_ID,
    runtime: AUTHOR_RUNTIME,
  });
}

const COMMITTED: GroupShareAnswer = {
  data: {
    groupHead: null,
    outcome: "committed",
    readModelApplied: true,
    response: {},
  },
};

/** The server's refusal, as the engine reports it for a change that it had sent. */
const PAYMENT_REQUIRED: GroupShareAnswer = {
  data: {
    error: "The organization needs a subscription",
    errorCode: "payment_required",
    outcome: "initial_refusal",
    serverMayHaveCommitted: false,
    status: 402,
  },
};

const EARLIER_SETTLED: GroupShareAnswer = {
  data: { outcome: "earlier_change_settled" },
};

describe("runEngineShareContainerWithGroup", () => {
  test("says what the user wants and by which name, and reads nothing itself", async () => {
    const engine = createGroupShareEngine([COMMITTED]);
    expect(await share(engine.client)).toBe(true);
    expect(engine.operations()).toEqual(["setGrant"]);
    const [sent] = engine.shares();
    expect(sent).toMatchObject({
      accessLevel: "write",
      chosenGroupName: "Engineering",
      containerId: FOLDER_ID,
      groupId: GROUP_ID,
      scope: { identityTrustDomain: CANONICAL_ORIGIN, organizationId: ORG_ID },
    });
  });

  test("asks again until the engine has read everyone", async () => {
    const more: GroupShareAnswer = { data: { outcome: "continue" } };
    const engine = createGroupShareEngine([more, more, COMMITTED]);
    expect(await share(engine.client)).toBe(true);
    expect(engine.shares()).toHaveLength(3);
  });

  test("a group that has the access already counts as shared", async () => {
    const engine = createGroupShareEngine([
      { data: { outcome: "already_so" } },
    ]);
    expect(await share(engine.client)).toBe(true);
    expect(engine.operations()).toEqual(["setGrant"]);
  });

  test("reads the organization again if the engine has not taken in the change", async () => {
    const engine = createGroupShareEngine([
      { data: { ...COMMITTED.data, readModelApplied: false } },
    ]);
    expect(await share(engine.client)).toBe(true);
    expect(engine.operations()).toEqual(["setGrant", "syncReadModel"]);
  });

  test("reads the organization again if the same share had landed without an answer", async () => {
    const engine = createGroupShareEngine([
      EARLIER_SETTLED,
      { data: { outcome: "already_so" } },
    ]);
    expect(await share(engine.client)).toBe(true);
    expect(engine.operations()).toEqual([
      "setGrant",
      "syncReadModel",
      "setGrant",
    ]);
  });

  test("reads the organization again even if the share after that is refused", async () => {
    const engine = createGroupShareEngine([EARLIER_SETTLED, PAYMENT_REQUIRED]);
    await expect(share(engine.client)).rejects.toThrow("subscription");
    expect(engine.operations()).toEqual([
      "setGrant",
      "syncReadModel",
      "setGrant",
    ]);
  });

  test("shares nothing while an earlier change cannot be settled", async () => {
    const engine = createGroupShareEngine([
      { data: { error: "offline", outcome: "earlier_change_open" } },
    ]);
    await expect(share(engine.client)).rejects.toBeInstanceOf(
      PendingPrincipalMutationError,
    );
    expect(engine.operations()).toEqual(["setGrant"]);
  });
});

function storeOperations(client: EngineClient) {
  const logged: Array<string | Error> = [];
  const operations = createEngineContainerStoreOperations({
    client,
    findFreshNodeOrFallback: async (_id, fallback) => fallback,
    getApiBaseUrl: () => API_BASE_URL,
    getNodes: () => [
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: FOLDER_ID,
        kind: "container",
        name: "Plans",
        organizationId: ORG_ID,
        parentId: null,
        syncState: syncedContainerDocumentObjectSyncState,
        systemSlot: null,
      },
    ],
    getReady: () => true,
    getRuntime: () =>
      AUTHOR_RUNTIME as unknown as ContainerContentsStoreRuntime,
    getSummary: () => undefined,
    listSummaries: () => [],
    logError: (message) => {
      logged.push(message);
    },
    refreshLocalContainers: async () => undefined,
  });
  return { logged, operations };
}

test("the store passes on why the server refused to share with a group", async () => {
  const engine = createGroupShareEngine([PAYMENT_REQUIRED]);
  const { logged, operations } = storeOperations(engine.client);
  const error = await operations
    .shareWithGroup(FOLDER_ID, GROUP_ID, "read", {
      expectedGroupName: "Engineering",
    })
    .catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(EngineRemoteWorkflowError);
  expect(error).toMatchObject({ operation: "setGrant", status: 402 });
  expect(shareFailureReason(error)).toBe("payment_required");
  expect(logged).toEqual([]);
});

test("the store throws only if the group has another name than the chosen one", async () => {
  const other = createGroupShareEngine([
    { data: { outcome: "other_group_name" } },
  ]);
  const refused = storeOperations(other.client);
  await expect(
    refused.operations.shareWithGroup(FOLDER_ID, GROUP_ID, "read", {
      expectedGroupName: "Executives",
    }),
  ).rejects.toBeInstanceOf(GroupShareNameMismatchError);
  expect(refused.logged).toEqual([]);
  expect(other.shares()).toHaveLength(1);

  const unreadable = createGroupShareEngine([
    { error: "group metadata authentication failed" },
  ]);
  const failed = storeOperations(unreadable.client);
  expect(
    await failed.operations.shareWithGroup(FOLDER_ID, GROUP_ID, "read", {
      expectedGroupName: "Engineering",
    }),
  ).toBe(false);
  expect(failed.logged).toEqual([
    "Failed to share container with group in engine",
  ]);
});
