import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineRemoteGroupCommitBaseInput } from "@tearleads/core/engine-wasm";
import {
  PendingPrincipalMutationError,
  PrincipalMutationOutcomeUnknownError,
} from "../../data/principals/principalMutationJournalRecord";
import type { EngineClient } from "../../engine";
import { runEngineGroupChange } from "./engineOrgGroupCommit";
import { assertJournalCommitted } from "./engineOrgMutationEnv";
import * as rootRefresh from "./engineRootRefreshWorkflow";

afterEach(() => {
  mock.restore();
});

/** Answers each run with the next of `results`, and the last one again after that. */
function workflowClient(...results: Record<string, unknown>[]): EngineClient {
  const left = [...results];
  const client = {
    dispatch: async () => ({
      kind: "syncStatus",
      status: {
        effects: [],
        lastWorkflowResult: left.length > 1 ? left.shift() : left[0],
      },
    }),
    onSyncStatus: () => () => undefined,
  };
  return client as unknown as EngineClient;
}

const dummyCommitInput = {
  author: {
    identityTrustDomain: "https://api.example.test",
    signerPublicKeyBase64: "",
    signerSecretKeyBase64: "",
    signerUserId: "user-1",
    signingFingerprint: "sig-1",
  },
  containerId: "container-1",
  groupId: "group-1",
  operation: "revokeGrant",
  scope: {
    identityBundleFormat: 2,
    identityTrustDomain: "https://api.example.test",
    organizationId: "org-1",
    signingFingerprint: "sig-1",
    userId: "user-1",
  },
} as unknown as EngineRemoteGroupCommitBaseInput & {
  readonly containerId: string;
  readonly operation: "revokeGrant";
};

test("assertJournalCommitted returns committed responses and maps outcome_unknown to PrincipalMutationOutcomeUnknownError", () => {
  expect(
    assertJournalCommitted(
      { outcome: "committed", response: { ok: true } },
      "createGroup",
      "fallback",
    ),
  ).toEqual({ ok: true });

  expect(() =>
    assertJournalCommitted(
      {
        error: "HTTP 503 Service Unavailable",
        outcome: "outcome_unknown",
        serverMayHaveCommitted: true,
      },
      "createGroup",
      "fallback",
    ),
  ).toThrow(PrincipalMutationOutcomeUnknownError);

  expect(() =>
    assertJournalCommitted(
      { error: "transport dropped", serverMayHaveCommitted: true },
      "createGroup",
      "fallback",
    ),
  ).toThrow(PrincipalMutationOutcomeUnknownError);

  expect(() =>
    assertJournalCommitted(
      { error: "403 Forbidden", outcome: "initial_refusal" },
      "createGroup",
      "fallback",
    ),
  ).toThrow("403 Forbidden");
});

test("runEngineGroupChange maps Rust pending-journal conflict errors to PendingPrincipalMutationError", async () => {
  const client = workflowClient({
    error:
      "conflict: pending principal mutation journal already exists for scope-1",
    kind: "remoteOrgWorkflow",
    ok: false,
    operation: "revokeGrant",
    requestId: null,
    serverMayHaveCommitted: false,
  });

  const caught = await runEngineGroupChange(
    client,
    dummyCommitInput,
    "fallback",
  ).catch((error: unknown) => error);
  expect(caught).toBeInstanceOf(PendingPrincipalMutationError);
  expect((caught as PendingPrincipalMutationError).cause).toBeInstanceOf(Error);
  expect(
    ((caught as PendingPrincipalMutationError).cause as Error).message,
  ).toContain("pending principal mutation journal already exists");
});

test("runEngineGroupChange maps Rust outcome_unknown payloads to PrincipalMutationOutcomeUnknownError", async () => {
  const client = workflowClient({
    data: {
      error: "HTTP 503 Service Unavailable",
      groupId: "group-1",
      outcome: "outcome_unknown",
      serverMayHaveCommitted: true,
    },
    kind: "remoteOrgWorkflow",
    ok: true,
    operation: "revokeGrant",
    requestId: null,
  });

  await expect(
    runEngineGroupChange(client, dummyCommitInput, "fallback"),
  ).rejects.toBeInstanceOf(PrincipalMutationOutcomeUnknownError);
});

const answered = (data: Record<string, unknown>) => ({
  data,
  kind: "remoteOrgWorkflow",
  ok: true,
  operation: "revokeGrant",
  requestId: null,
});
const committed = answered({
  outcome: "committed",
  readModelApplied: true,
  response: { groupPolicy: {} },
});
const diverged = {
  error: "remote workflow diverged",
  errorCode: "replay_diverged",
  kind: "remoteOrgWorkflow",
  ok: false,
  operation: "revokeGrant",
  requestId: null,
  serverMayHaveCommitted: false,
};

test("a change goes on until the engine has read everybody", async () => {
  const more = answered({ outcome: "continue" });
  const change = await runEngineGroupChange(
    workflowClient(more, more, diverged, committed),
    dummyCommitInput,
    "fallback",
  );
  expect(change).toEqual({
    groupHead: null,
    readModelApplied: true,
    response: { groupPolicy: {} },
  });
});

test("a device that does not know the organization yet has its folders listed once", async () => {
  const listed = spyOn(
    rootRefresh,
    "runEngineRefreshRootLane",
  ).mockResolvedValue(true);
  const notReady = answered({ outcome: "not_ready" });
  const change = await runEngineGroupChange(
    workflowClient(notReady, committed),
    dummyCommitInput,
    "fallback",
  );
  expect(change?.readModelApplied).toBe(true);
  expect(
    listed.mock.calls.map(([, options]) => options?.organizationId),
  ).toEqual(["org-1"]);
  await expect(
    runEngineGroupChange(
      workflowClient(notReady),
      dummyCommitInput,
      "fallback",
    ),
  ).rejects.toThrow("fallback");
  expect(listed).toHaveBeenCalledTimes(2);
});

test("nothing is committed if there was nothing left to change", async () => {
  const change = await runEngineGroupChange(
    workflowClient(answered({ outcome: "already_so" })),
    dummyCommitInput,
    "fallback",
  );
  expect(change).toBeNull();
});

test("a change that never gets further ends with an error", async () => {
  for (const [answer, message] of [
    [answered({ outcome: "continue" }), "fallback"],
    [diverged, "remote workflow diverged"],
    [{ ...diverged, errorCode: "replay_diverged_outcome_unknown" }, "diverged"],
  ] as const) {
    await expect(
      runEngineGroupChange(
        workflowClient(answer),
        dummyCommitInput,
        "fallback",
      ),
    ).rejects.toThrow(message);
  }
});
