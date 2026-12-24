import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Tearleads } from "../../Tearleads";
import * as authSession from "../auth/engineAuthSessionHelpers";
import * as liveSyncCredentials from "../engineLiveSyncCredentials";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
} from "./engineOrgMutationEnv";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";
import * as orgSigner from "./engineOrgSigner";
import * as policyReader from "./enginePolicyReader";

afterEach(() => {
  mock.restore();
});

const KEY = "AAAA";
const API = "https://api.example.test";

test("only a retry sends a saved change, and the engine finds out who signed the history", async () => {
  const signer = {
    deviceId: null,
    fingerprint: "fp-alice",
    publicKeyBase64: KEY,
  } as unknown as orgSigner.EngineOrgSigner;
  spyOn(orgSigner, "resolveEngineOrgSigner").mockResolvedValue(signer);
  spyOn(policyReader, "resolvePolicyReader").mockResolvedValue({
    organizationId: "org-1",
    rootSigningFingerprint: "fp-alice",
    runtime: { crypto: {} },
    signer,
    userId: "user-alice",
  } as unknown as Awaited<ReturnType<typeof policyReader.resolvePolicyReader>>);
  spyOn(authSession, "ensureAuthenticatedEngineSyncSession").mockResolvedValue(
    undefined as never,
  );
  spyOn(liveSyncCredentials, "buildSyncCredentialsPayload").mockResolvedValue(
    {} as never,
  );
  const sent: unknown[] = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      sent.push(input);
      return { outcome: "recovered" };
    },
  );
  const client = {
    dispatch: async ({ method }: { readonly method: string }) =>
      method === "getOrgReadModel"
        ? { kind: "orgReadModel", readModel: { state: { cursor: "c-1" } } }
        : { kind: "policyJournalStatus", status: { status: "pending" } },
  } as unknown as OrgMutationEnv["client"];
  const tearleads = {
    identity: { signingFingerprint: "fp-alice" },
    network: { online: false },
    runtime: { input: () => ({ auth: { userId: "user-alice" }, crypto: {} }) },
    session: {},
  } as unknown as Tearleads;
  // The engine settles a saved change itself, before it makes the next one.
  const { journalScope } = await prepareOrgMutationEnv(client, tearleads, API);
  expect(sent).toEqual([]);
  const actions = createEnginePolicyJournalActions(client, tearleads, API);
  await actions.retryPendingPolicyMutation("org-1");
  expect(sent).toEqual([
    {
      operation: "policyJournalRecover",
      readModelCursor: "c-1",
      scope: journalScope,
      signingPublicKeyBase64: KEY,
    },
  ]);
});
