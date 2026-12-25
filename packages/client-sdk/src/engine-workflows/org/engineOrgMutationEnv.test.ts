import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { PendingPrincipalMutationError } from "../../data/principals/principalMutationJournalRecord";
import type { Tearleads } from "../../Tearleads";
import * as authSession from "../auth/engineAuthSessionHelpers";
import * as liveSyncCredentials from "../engineLiveSyncCredentials";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import * as groupNames from "./engineGroupNameHydration";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
  settleSavedGroupChange,
} from "./engineOrgMutationEnv";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";
import * as readModelAdapter from "./engineOrgReadModelAdapter";
import * as orgSigner from "./engineOrgSigner";
import * as policyReader from "./enginePolicyReader";

afterEach(() => {
  mock.restore();
});

const KEY = "AAAA";

/** The next change, on an install that has one saved if `status` says so. */
async function settle(status: string, outcome: Record<string, unknown>) {
  const sent: unknown[] = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      sent.push(input);
      return outcome;
    },
  );
  const journal = {
    scope: { organizationId: "org-1" },
    signingPublicKeyBase64: KEY,
  } as unknown as Parameters<typeof settleSavedGroupChange>[1];
  const client = {
    dispatch: async () => ({ kind: "policyJournalStatus", status: { status } }),
  } as unknown as Parameters<typeof settleSavedGroupChange>[0];
  const signers = [{ signingPublicKeyBase64: KEY, userId: "user-alice" }];
  const settled = settleSavedGroupChange(client, journal, async () => signers);
  return {
    recovery: { operation: "policyJournalRecover", ...journal, signers },
    sent,
    settled,
  };
}

test("a saved change goes out again before the next one", async () => {
  for (const outcome of ["recovered", "settled"]) {
    const { recovery, sent, settled } = await settle("pending", { outcome });
    expect(await settled).toBe(true);
    expect(sent).toEqual([recovery]);
    mock.restore();
  }
  const { sent, settled } = await settle("empty", {});
  expect(await settled).toBe(false);
  expect(sent).toEqual([]);
});

test("the next change waits while nobody knows what became of a saved one", async () => {
  const { settled } = await settle("pending", {
    error: "no answer",
    outcome: "outcome_unknown",
  });
  const error = await settled.catch((error: unknown) => error);
  expect(error).toBeInstanceOf(PendingPrincipalMutationError);
  expect((error as Error).cause).toEqual(new Error("no answer"));
});

test("a change does not fail if only the organization cannot be read again", async () => {
  const offline = new Error("offline");
  const sync = spyOn(
    remoteWorkflow,
    "runEngineRemoteOrgWorkflow",
  ).mockRejectedValue(offline);
  const logged: unknown[] = [];
  const env = {
    organizationId: "org-1",
    tearleads: {
      logError: (_message: string, cause: unknown) => logged.push(cause),
    },
    userId: "user-alice",
  } as unknown as OrgMutationEnv;
  // With `null`, the page would show what is stored and not ask the server.
  expect(await reconcileAfterOrgMutation(env, false)).toBeUndefined();
  expect(sync).toHaveBeenCalledTimes(2);
  expect(logged).toEqual([offline]);
});

test("the next change and a retry both name who may have signed the history", async () => {
  const signer = {
    deviceId: null,
    fingerprint: "fp-alice",
    publicKeyBase64: KEY,
  } as unknown as orgSigner.EngineOrgSigner;
  const signers = [{ signingPublicKeyBase64: KEY, userId: "user-alice" }];
  spyOn(orgSigner, "resolveEngineOrgSigner").mockResolvedValue(signer);
  spyOn(policyReader, "resolvePolicyReader").mockResolvedValue({
    organizationId: "org-1",
    rootSigningFingerprint: "fp-alice",
    runtime: { crypto: {} },
    signer,
    userId: "user-alice",
  } as unknown as Awaited<ReturnType<typeof policyReader.resolvePolicyReader>>);
  spyOn(policyReader, "resolvePolicyReaderSigners").mockResolvedValue(signers);
  spyOn(authSession, "ensureAuthenticatedEngineSyncSession").mockResolvedValue(
    undefined as never,
  );
  spyOn(liveSyncCredentials, "buildSyncCredentialsPayload").mockResolvedValue(
    {} as never,
  );
  const asked: unknown[] = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      asked.push(input.operation, "signers" in input && input.signers);
      return { outcome: "recovered" };
    },
  );
  const client = {
    dispatch: async ({ method }: { readonly method: string }) => {
      asked.push(method);
      return method === "getOrgReadModel"
        ? { kind: "orgReadModel", readModel: { state: { cursor: "c-1" } } }
        : { kind: "policyJournalStatus", status: { status: "pending" } };
    },
  } as unknown as OrgMutationEnv["client"];
  const tearleads = {
    identity: { signingFingerprint: "fp-alice" },
    network: { online: true },
    runtime: { input: () => ({ auth: { userId: "user-alice" }, crypto: {} }) },
    session: {},
  } as unknown as Tearleads;
  const api = "https://api.example.test";
  // What the page knows of the organization is read after the saved change is settled.
  await prepareOrgMutationEnv(client, tearleads, api);
  expect(asked.splice(0)).toEqual([
    "getPolicyJournalStatus",
    "policyJournalRecover",
    signers,
    "syncReadModel",
    false,
    "getOrgReadModel",
  ]);
  const actions = createEnginePolicyJournalActions(client, tearleads, api);
  await actions.retryPendingPolicyMutation("org-1");
  expect(asked.slice(-2)).toEqual(["policyJournalRecover", signers]);
});

/** Reads the lists again after a change. The first `failures` tries get no answer. */
async function reconcile(readModelApplied: boolean, failures: number) {
  let reads = 0;
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      expect(input.operation).toBe("syncReadModel");
      reads += 1;
      if (reads <= failures) throw new Error("no answer");
      return {};
    },
  );
  const directory = { groups: [] };
  spyOn(readModelAdapter, "projectEngineDirectoryAndGroups").mockReturnValue(
    directory as never,
  );
  spyOn(groupNames, "hydrateEngineCustomGroupNames").mockImplementation(
    async (input) => input.directory,
  );
  const lists = await reconcileAfterOrgMutation(
    {
      client: {
        dispatch: async () => ({ kind: "orgReadModel", readModel: {} }),
      },
      organizationId: "org-1",
      userId: "user-alice",
    } as unknown as OrgMutationEnv,
    readModelApplied,
  ).catch((error: unknown) => error);
  mock.restore();
  return { lists: lists === directory ? "shown" : lists, reads };
}

test("the lists are read again after a change, unless its answer brought them", async () => {
  expect(await reconcile(true, 0)).toEqual({ lists: "shown", reads: 0 });
  expect(await reconcile(false, 0)).toEqual({ lists: "shown", reads: 1 });
});

test("one lost answer does not keep the change out of the lists", async () => {
  expect(await reconcile(false, 1)).toEqual({ lists: "shown", reads: 2 });
  expect(await reconcile(false, 2)).toEqual({
    lists: new Error("no answer"),
    reads: 2,
  });
});
