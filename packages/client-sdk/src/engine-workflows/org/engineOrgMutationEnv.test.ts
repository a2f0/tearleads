import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { PendingPrincipalMutationError } from "../../data/principals/principalMutationJournalRecord";
import type { Tearleads } from "../../Tearleads";
import * as authSession from "../auth/engineAuthSessionHelpers";
import * as liveSyncCredentials from "../engineLiveSyncCredentials";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { resolveUncachedGrantUserTargets } from "./engineOrgContainerRemat";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  resolveTargetsForUsers,
  settleSavedGroupChange,
} from "./engineOrgMutationEnv";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";
import * as orgSigner from "./engineOrgSigner";
import * as policyReader from "./enginePolicyReader";

afterEach(() => {
  mock.restore();
});

const KEY = "AAAA";

interface UserRequest {
  readonly organizationId?: string;
  readonly userId?: string;
}

/** The policies of `org-1` say who Alice and Bob are, and none says who Eve is. */
function setup() {
  const reads: Array<string | undefined> = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      const { organizationId, userId } = input as UserRequest;
      const isNamed = organizationId === "org-1" && userId !== "user-eve";
      if (!isNamed) return { found: false };
      return {
        encapsulationKeyFingerprint: "enc-fp",
        encapsulationPublicKey: KEY,
        signingKeyFingerprint: `fp-${userId}`,
        signingPublicKey: KEY,
      };
    },
  );
  spyOn(remoteWorkflow, "runEngineRemoteAuthWorkflow").mockImplementation(
    async (_client, input) => {
      reads.push((input as UserRequest).userId);
      return {
        devices: [],
        headKeyEpoch: 1,
        headStateHash: "a".repeat(64),
        headUserEncryptionKeyFingerprint: "b".repeat(64),
        headUserEncryptionPublicKey: KEY,
        present: true,
      };
    },
  );
  const env = {
    apiBaseUrl: "https://api.example.test",
    client: {
      dispatch: async () => ({
        kind: "orgReadModel",
        readModel: {
          grants: [{ subjectId: "user-eve", subjectType: "user" }],
        },
      }),
    },
    organizationId: "org-1",
    readModel: {
      directoryUsers: [
        { signingKeyFingerprint: "fp-user-bob", userId: "user-bob" },
        { signingKeyFingerprint: "fp-invented", userId: "user-eve" },
      ],
    },
    rootSigningFingerprint: "fp-user-alice",
    targetCache: new Map(),
    userId: "user-alice",
  } as unknown as OrgMutationEnv;
  return { env, reads };
}

test("somebody whom no signed policy names is not wrapped a key for", async () => {
  const { env, reads } = setup();
  const everyone = ["user-bob", "user-eve"];
  await expect(resolveTargetsForUsers(env, everyone)).rejects.toThrow(
    "User encryption target is unavailable for user-eve",
  );
  // A folder may be shared with them. Then the engine reads them itself.
  const known = await resolveTargetsForUsers(env, everyone, "known");
  expect(known.map((target) => target.userId)).toEqual(["user-bob"]);
  await resolveUncachedGrantUserTargets(env);
  expect(reads).toEqual(["user-bob"]);
  expect(env.targetCache.has("user-eve")).toBe(false);
});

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
    network: { online: false },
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
    "getOrgReadModel",
  ]);
  const actions = createEnginePolicyJournalActions(client, tearleads, api);
  await actions.retryPendingPolicyMutation("org-1");
  expect(asked.slice(-2)).toEqual(["policyJournalRecover", signers]);
});
