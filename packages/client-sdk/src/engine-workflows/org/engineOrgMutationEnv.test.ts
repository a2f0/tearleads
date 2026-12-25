import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { Tearleads } from "../../Tearleads";
import * as authSession from "../auth/engineAuthSessionHelpers";
import * as liveSyncCredentials from "../engineLiveSyncCredentials";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import {
  type OrgMutationEnv,
  prepareOrgMutationEnv,
  reconcileAfterOrgMutation,
} from "./engineOrgMutationEnv";
import { createEnginePolicyJournalActions } from "./engineOrgPolicyWorkflows";
import * as orgSigner from "./engineOrgSigner";
import * as policyReader from "./enginePolicyReader";

afterEach(() => {
  mock.restore();
});

const KEY = "AAAA";
const API = "https://api.example.test";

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
    network: { online: true },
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
