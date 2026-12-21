import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineClient } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { resolveEngineOrganizationMembersHead } from "./engineOrgMembersHead";
import type { OrgMutationEnv } from "./engineOrgMutationEnv";
import { loadOrgAndAdminsBundles } from "./engineOrgPolicyLoading";
import * as policyMetadata from "./enginePolicyMetadata";
import { collectEnginePolicySigners } from "./enginePolicyResolution";

afterEach(() => {
  mock.restore();
});

const STATE_HASH_ORG = "a".repeat(64);
const STATE_HASH_ADMINS = "b".repeat(64);
const STATE_HASH_MEMBERS = "c".repeat(64);
const ORG_ID = "11111111-1111-4111-8111-111111111111";
const ADMINS_ID = "22222222-2222-4222-8222-222222222222";
const MEMBERS_ID = "33333333-3333-4333-8333-333333333333";

function makeBundle(
  principalType: "group" | "organization",
  id: string,
  hash: string,
) {
  return {
    currentGrants: [],
    currentMemberEnvelopes: {
      envelopes: [],
      epoch: 1,
      principalId: id,
      principalType,
      stateHash: hash,
    },
    currentPayload: { ciphertext: "descriptor-ct" },
    currentProjection: [],
    currentState: {
      createdAt: "2026-04-02T12:00:00.000Z",
      encapsulationPublicKey: "enc-pk",
      externalAuthority: null,
      grantCount: 0,
      grantRoot: "0".repeat(64),
      keyEpoch: 1,
      keyFingerprint: "1".repeat(64),
      memberCount: 1,
      memberEnvelopesRoot: "2".repeat(64),
      membershipMode: "projection" as const,
      membershipRoot: "3".repeat(64),
      payloadCiphertextHash: "4".repeat(64),
      prevStateHash: null,
      principalId: id,
      principalType,
      projectionRoot: "5".repeat(64),
      signature: "sig",
      signedAt: "2026-04-02T12:00:00.000Z",
      signerDeviceId: "root",
      signerUserId: "user-alice",
      signerUserKeyFingerprint: "6".repeat(64),
      stateHash: hash,
      version: 1,
    },
  };
}

interface CapturedOrgOp {
  readonly operation?: unknown;
  readonly principalType?: unknown;
  readonly userId?: unknown;
}

test("collectEnginePolicySigners never imports directory users and only imports caller root when missing", async () => {
  const calls: CapturedOrgOp[] = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      calls.push(input as CapturedOrgOp);
      return {
        signingKeyFingerprint: "fp-alice",
        signingPublicKey: "pk-alice",
      };
    },
  );

  const client = {} as EngineClient;
  const withKey = await collectEnginePolicySigners({
    callerDeviceSigner: {
      fingerprint: "fp-alice-dev",
      publicKeyBase64: "pk-alice-dev",
      userId: "user-alice",
    },
    callerRootSigner: {
      signingKeyFingerprint: "fp-alice",
      signingPublicKeyBase64: "pk-alice",
      userId: "user-alice",
    },
    client,
  });
  expect(calls).toEqual([]);
  expect(withKey).toHaveLength(2);

  const withoutKey = await collectEnginePolicySigners({
    callerRootSigner: {
      signingKeyFingerprint: "fp-alice",
      signingPublicKeyBase64: null,
      userId: "user-alice",
    },
    client,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]?.operation).toBe("importVerifiedUser");
  expect(calls[0]?.userId).toBe("user-alice");
  expect(withoutKey).toEqual([
    {
      deviceId: "root",
      signingKeyFingerprint: "fp-alice",
      signingPublicKeyBase64: "pk-alice",
      userId: "user-alice",
    },
  ]);
});

test("loadOrgAndAdminsBundles verifies policies without pre-importing directory users or admins", async () => {
  const orgOps: CapturedOrgOp[] = [];
  const authOps: Array<Record<string, unknown>> = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      const record = input as CapturedOrgOp;
      orgOps.push(record);
      if (record.principalType === "organization") {
        return {
          currentBundle: makeBundle("organization", ORG_ID, STATE_HASH_ORG),
        };
      }
      return {
        currentBundle: makeBundle("group", ADMINS_ID, STATE_HASH_ADMINS),
      };
    },
  );
  spyOn(remoteWorkflow, "runEngineRemoteAuthWorkflow").mockImplementation(
    async (_client, input) => {
      authOps.push(input as Record<string, unknown>);
      return {};
    },
  );
  spyOn(policyMetadata, "parseEngineOrgAuthorityDescriptor").mockReturnValue({
    adminGroupId: ADMINS_ID,
    groupHeads: [
      {
        keyEpoch: 1,
        keyFingerprint: "1".repeat(64),
        principalId: ADMINS_ID,
        principalType: "group",
        stateHash: STATE_HASH_ADMINS,
        version: 1,
      },
      {
        keyEpoch: 1,
        keyFingerprint: "2".repeat(64),
        principalId: MEMBERS_ID,
        principalType: "group",
        stateHash: STATE_HASH_MEMBERS,
        version: 1,
      },
    ],
    memberGroupId: MEMBERS_ID,
    organizationId: ORG_ID,
    version: 2,
  });

  const env = {
    apiBaseUrl: "https://api.tearleads.test",
    client: {} as EngineClient,
    organizationId: ORG_ID,
    readModel: {
      directoryUsers: [
        { signingKeyFingerprint: "fp-invented-eve", userId: "user-eve" },
      ],
      groupMembers: [{ groupId: ADMINS_ID, userId: "user-eve" }],
      groups: [{ groupId: ADMINS_ID, isBuiltin: true }],
      state: { memberGroupId: MEMBERS_ID },
    },
    rootSigningFingerprint: "fp-alice",
    rootSigningPublicKeyBase64: "pk-alice",
    signer: {
      credentials: { deviceId: "root" },
      fingerprint: "fp-alice",
      publicKeyBase64: "pk-alice",
    },
    targetCache: new Map(),
    userId: "user-alice",
  } as unknown as OrgMutationEnv;

  const loaded = await loadOrgAndAdminsBundles(env);
  expect(loaded.descriptor.adminGroupId).toBe(ADMINS_ID);
  expect(orgOps.map((op) => op.operation)).toEqual([
    "loadPolicyHistory",
    "loadPolicyHistory",
  ]);
  expect(authOps).toEqual([]);
  expect(env.targetCache.size).toBe(0);
});

test("resolveEngineOrganizationMembersHead verifies org history without pre-importing directory users", async () => {
  const orgOps: CapturedOrgOp[] = [];
  const authOps: Array<Record<string, unknown>> = [];
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      orgOps.push(input as CapturedOrgOp);
      return {
        currentBundle: makeBundle("organization", ORG_ID, STATE_HASH_ORG),
        externalAuthority: { currentHead: {}, states: [] },
        head: {
          encapsulationPublicKey: "enc-pk",
          keyEpoch: 1,
          keyFingerprint: "1".repeat(64),
          memberUserIds: ["user-alice"],
          principalId: ORG_ID,
          principalType: "organization",
          stateHash: STATE_HASH_ORG,
          version: 1,
        },
      };
    },
  );
  spyOn(remoteWorkflow, "runEngineRemoteAuthWorkflow").mockImplementation(
    async (_client, input) => {
      authOps.push(input as Record<string, unknown>);
      return {};
    },
  );
  spyOn(policyMetadata, "parseEngineOrgAuthorityDescriptor").mockReturnValue({
    adminGroupId: ADMINS_ID,
    groupHeads: [
      {
        keyEpoch: 1,
        keyFingerprint: "2".repeat(64),
        principalId: MEMBERS_ID,
        principalType: "group",
        stateHash: STATE_HASH_MEMBERS,
        version: 3,
      },
    ],
    memberGroupId: MEMBERS_ID,
    organizationId: ORG_ID,
    version: 2,
  });

  const tearleads = {
    identity: { signingFingerprint: "fp-alice", signingKeyPair: null },
    runtime: {
      input: () => ({
        crypto: {
          signingFingerprint: "fp-alice",
          signingKeyPair: { signingPublicKey: new Uint8Array([1, 2, 3]) },
        },
      }),
    },
  } as unknown as Tearleads;

  const head = await resolveEngineOrganizationMembersHead({
    apiBaseUrl: "https://api.tearleads.test",
    client: {} as EngineClient,
    organizationId: ORG_ID,
    readModel: {
      directoryUsers: [
        { signingKeyFingerprint: "fp-invented-eve", userId: "user-eve" },
      ],
      groups: [],
      state: { organizationStateHash: STATE_HASH_ORG },
    } as unknown as Parameters<
      typeof resolveEngineOrganizationMembersHead
    >[0]["readModel"],
    signer: {
      credentials: { deviceId: "root" },
      fingerprint: "fp-alice",
      publicKeyBase64: "pk-alice",
    } as unknown as Parameters<
      typeof resolveEngineOrganizationMembersHead
    >[0]["signer"],
    tearleads,
    userId: "user-alice",
  });

  expect(head?.stateHash).toBe(STATE_HASH_MEMBERS);
  expect(orgOps.map((op) => op.operation)).toEqual(["loadPolicyHistory"]);
  expect(authOps).toEqual([]);
});
