import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { deriveOrganizationMetadataContainerSystemSlot } from "@tearleads/crypto";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { Tearleads } from "../../Tearleads";
import * as remoteWorkflow from "../engineRemoteWorkflow";
import { resolveEngineOrganizationMembersHead } from "./engineOrgMembersHead";
import type { OrgMutationEnv } from "./engineOrgMutationEnv";
import { loadOrgAndAdminsBundles } from "./engineOrgPolicyLoading";
import * as policyMetadata from "./enginePolicyMetadata";
import { collectEnginePolicySigners } from "./enginePolicyResolution";
import * as rootRefresh from "./engineRootRefreshWorkflow";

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

function stubOrgPolicyAndDescriptor(onOrgOp: (op: CapturedOrgOp) => void) {
  spyOn(remoteWorkflow, "runEngineRemoteOrgWorkflow").mockImplementation(
    async (_client, input) => {
      onOrgOp(input as CapturedOrgOp);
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
}

function makeMembersHeadInput(
  client: EngineClient,
  directoryUsers: ReadonlyArray<{
    readonly signingKeyFingerprint: string;
    readonly userId: string;
  }> = [],
) {
  return {
    apiBaseUrl: "https://api.tearleads.test",
    client,
    organizationId: ORG_ID,
    readModel: {
      directoryUsers,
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
    tearleads: {
      identity: { signingFingerprint: "fp-alice", signingKeyPair: null },
      network: { online: true },
      runtime: {
        input: () => ({
          crypto: {
            signingFingerprint: "fp-alice",
            signingKeyPair: { signingPublicKey: new Uint8Array([1, 2, 3]) },
          },
        }),
      },
    } as unknown as Tearleads,
    userId: "user-alice",
  };
}

test("resolveEngineOrganizationMembersHead verifies org history without pre-importing directory users", async () => {
  const orgOps: CapturedOrgOp[] = [];
  const authOps: Array<Record<string, unknown>> = [];
  stubOrgPolicyAndDescriptor((op) => orgOps.push(op));
  spyOn(remoteWorkflow, "runEngineRemoteAuthWorkflow").mockImplementation(
    async (_client, input) => {
      authOps.push(input as Record<string, unknown>);
      return {};
    },
  );

  const client = {
    dispatch: async () => ({
      kind: "syncStatus",
      status: { authenticated: false, lifecycle: "idle" },
    }),
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;

  const head = await resolveEngineOrganizationMembersHead(
    makeMembersHeadInput(client, [
      { signingKeyFingerprint: "fp-invented-eve", userId: "user-eve" },
    ]),
  );

  expect(head?.stateHash).toBe(STATE_HASH_MEMBERS);
  expect(orgOps.map((op) => op.operation)).toEqual(["loadPolicyHistory"]);
  expect(authOps).toEqual([]);
});

test("resolveEngineOrganizationMembersHead waits for claimed metadata root verification before reading org policy", async () => {
  const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: ORG_ID,
  });
  const events: string[] = [];
  let verified = false;
  let listener: ((status: EngineWasmSyncStatus) => void) | null = null;
  let statusCalls = 0;

  const makeStatus = (busy: boolean): EngineWasmSyncStatus =>
    ({
      authenticated: true,
      discoveryHttpInFlight: false,
      lifecycle: "active",
      pendingDocumentSyncs: busy ? ["meta-doc"] : [],
      pendingHttpRequestId: busy ? 7 : null,
      rootRefreshInProgress: false,
      sessionStanding: "ok",
    }) as unknown as EngineWasmSyncStatus;

  const client = {
    dispatch: mock(async (command: { readonly method: string }) => {
      if (command.method === "syncStatus") {
        statusCalls += 1;
        if (statusCalls === 2) {
          queueMicrotask(() => {
            verified = true;
            events.push("metadata-verified");
            listener?.(makeStatus(false));
          });
        }
        return { kind: "syncStatus", status: makeStatus(!verified) };
      }
      if (command.method === "listContainers") {
        return {
          containers: [
            {
              claimedSystemSlot: metadataSlot,
              id: "000-spoofed-meta",
              organizationId: ORG_ID,
              systemSlot: metadataSlot,
            },
            {
              ...(verified ? {} : { claimedSystemSlot: metadataSlot }),
              id: "meta-root-1",
              organizationId: ORG_ID,
              systemSlot: metadataSlot,
            },
          ],
          kind: "containers",
        };
      }
      throw new Error(`unexpected dispatch ${command.method}`);
    }),
    onSyncStatus: (cb: (status: EngineWasmSyncStatus) => void) => {
      listener = cb;
      return () => {
        if (listener === cb) listener = null;
      };
    },
  } as unknown as EngineClient;

  stubOrgPolicyAndDescriptor((op) => events.push(`org:${op.operation}`));

  const head = await resolveEngineOrganizationMembersHead(
    makeMembersHeadInput(client),
  );

  expect(head?.stateHash).toBe(STATE_HASH_MEMBERS);
  expect(events).toEqual(["metadata-verified", "org:loadPolicyHistory"]);
});

test("resolveEngineOrganizationMembersHead stops cleanly after one syncNow nudge when claimed metadata stays refused", async () => {
  const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: ORG_ID,
  });
  const methods: string[] = [];
  const quietStatus = {
    authenticated: true,
    discoveryHttpInFlight: false,
    lifecycle: "active",
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    rootRefreshInProgress: false,
    sessionStanding: "ok",
  } as unknown as EngineWasmSyncStatus;

  const client = {
    dispatch: mock(async (command: { readonly method: string }) => {
      methods.push(command.method);
      if (command.method === "syncStatus") {
        return { kind: "syncStatus", status: quietStatus };
      }
      if (command.method === "listContainers") {
        return {
          containers: [
            {
              claimedSystemSlot: metadataSlot,
              id: "meta-root-1",
              organizationId: ORG_ID,
              systemSlot: metadataSlot,
            },
          ],
          kind: "containers",
        };
      }
      if (command.method === "syncNow") {
        return { kind: "syncStatus", status: quietStatus };
      }
      throw new Error(`unexpected dispatch ${command.method}`);
    }),
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;

  stubOrgPolicyAndDescriptor((op) => methods.push(`org:${op.operation}`));

  const head = await resolveEngineOrganizationMembersHead(
    makeMembersHeadInput(client),
  );

  expect(head?.stateHash).toBe(STATE_HASH_MEMBERS);
  expect(methods.filter((m) => m === "syncNow")).toHaveLength(1);
  expect(methods.at(-1)).toBe("org:loadPolicyHistory");
});

test("resolveEngineOrganizationMembersHead refreshes root lane when metadata root is missing", async () => {
  const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId: ORG_ID,
  });
  const events: string[] = [];
  let refreshed = false;
  const activeStatus = {
    authenticated: true,
    discoveryHttpInFlight: false,
    lifecycle: "active",
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    rootRefreshInProgress: false,
    sessionStanding: "ok",
  } as unknown as EngineWasmSyncStatus;

  spyOn(rootRefresh, "runEngineRefreshRootLane").mockImplementation(
    async (_client, options) => {
      events.push(`refresh:${options?.organizationId ?? "none"}`);
      refreshed = true;
      return true;
    },
  );
  stubOrgPolicyAndDescriptor((op) => events.push(`org:${op.operation}`));

  const client = {
    dispatch: mock(async (command: { readonly method: string }) => {
      if (command.method === "syncStatus") {
        return { kind: "syncStatus", status: activeStatus };
      }
      if (command.method === "listContainers") {
        return {
          containers: refreshed
            ? [
                {
                  id: "meta-root-1",
                  organizationId: ORG_ID,
                  systemSlot: metadataSlot,
                },
              ]
            : [],
          kind: "containers",
        };
      }
      throw new Error(`unexpected dispatch ${command.method}`);
    }),
    onSyncStatus: () => () => {},
  } as unknown as EngineClient;

  const head = await resolveEngineOrganizationMembersHead(
    makeMembersHeadInput(client),
  );

  expect(head?.stateHash).toBe(STATE_HASH_MEMBERS);
  expect(events).toEqual([`refresh:${ORG_ID}`, "org:loadPolicyHistory"]);
});
