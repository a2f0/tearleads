import { describe, expect, test } from "bun:test";
import type {
  ContainerContentsStoreRuntime,
  EngineClientCommand,
  EngineClientCommandResult,
} from "@tearleads/client-sdk";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
} from "../../../test/helpers/engineIntegrationHarness";
import {
  runEngineShareContainerWithGroup,
  runEngineShareContainerWithUser,
} from "./engineContainerShareWorkflow";

async function createAuthorRuntime(userId: string) {
  const signingKeyPair = generateSigningSeedAndKeyPair();
  const encapsulationKeyPair = generateKemSeedAndKeyPair();
  const signingFingerprint = await toFingerprint(
    signingKeyPair.signingPublicKey,
  );
  const runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto"> = {
    auth: {
      isAuthenticated: true,
      organizationId: "org-1",
      rootContainerId: "root-1",
      userId,
    },
    crypto: {
      artifactSigner: null,
      encapsulationKeyPair,
      signingFingerprint,
      signingKeyPair,
      userEncryptionSecretKeys: [],
    },
  };
  return { encapsulationKeyPair, runtime, signingFingerprint, signingKeyPair };
}

function makeOrgReadModelResult(input: {
  readonly appliedCursor?: string | null;
  readonly directoryUsers?: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }>;
  readonly groups?: ReadonlyArray<{
    readonly groupId: string;
    readonly name: string;
    readonly stateHash: string;
  }>;
}): EngineClientCommandResult {
  return {
    kind: "orgReadModel",
    readModel: {
      appliedCursor: input.appliedCursor ?? null,
      directoryUsers: input.directoryUsers ?? [],
      groups: input.groups ?? [],
    },
  } as unknown as EngineClientCommandResult;
}

function createShareWorkflowHarness(input: {
  readonly containerId: string;
  readonly directoryUsers?: ReadonlyArray<{
    readonly signingKeyFingerprint: string | null;
    readonly userId: string;
  }>;
  readonly onExtraCommand?: (
    cmd: EngineClientCommand,
  ) => EngineClientCommandResult;
  readonly onWorkflow: NonNullable<
    Parameters<typeof createWorkflowTransportHarness>[0]["onWorkflow"]
  >;
}) {
  let reqId = 500;
  const harness = createWorkflowTransportHarness({
    onCommand(cmd) {
      if (cmd.method === "syncQueryContainerProjections") {
        const id = ++reqId;
        queueMicrotask(() => {
          harness.emitSyncStatus(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                kind: "containerProjectionsQuery",
                ok: true,
                requestId: id,
                results: [
                  {
                    containerId: input.containerId,
                    kind: "projection",
                    metadataDocument: null,
                    metadataDocumentFailure: null,
                    projection: { containerId: input.containerId, version: 1 },
                  },
                ],
              },
              pendingHttpRequestId: null,
            }),
          );
        });
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: id }),
        };
      }
      if (input.onExtraCommand) return input.onExtraCommand(cmd);
      if (cmd.method === "getOrgReadModel") {
        return makeOrgReadModelResult({
          directoryUsers: input.directoryUsers ?? [],
        });
      }
      throw new Error(`Unexpected command: ${cmd.method}`);
    },
    onWorkflow: input.onWorkflow,
  });
  return harness;
}

async function createTestUserKeys() {
  const signing = generateSigningSeedAndKeyPair();
  const rootKem = generateKemSeedAndKeyPair();
  const epochKem = generateKemSeedAndKeyPair();
  return {
    epochKemFp: await toFingerprint(epochKem.publicKey),
    epochKemPkB64: bytesToBase64(epochKem.publicKey),
    importData: {
      encapsulationKeyFingerprint: await toFingerprint(rootKem.publicKey),
      encapsulationPublicKey: bytesToBase64(rootKem.publicKey),
      signingKeyFingerprint: await toFingerprint(signing.signingPublicKey),
      signingPublicKey: bytesToBase64(signing.signingPublicKey),
    },
    signingFp: await toFingerprint(signing.signingPublicKey),
  };
}

function makeDeviceStateData(
  epoch: number,
  stateHash: string,
  kemFp: string,
  kemPkB64: string,
) {
  return {
    headKeyEpoch: epoch,
    headStateHash: stateHash,
    headUserEncryptionKeyFingerprint: kemFp,
    headUserEncryptionPublicKey: kemPkB64,
    present: true,
  };
}

function shareWithBob(
  client: ReturnType<typeof createShareWorkflowHarness>["client"],
  runtime: Pick<ContainerContentsStoreRuntime, "auth" | "crypto">,
  accessLevel: "read" | "write" = "read",
) {
  return runEngineShareContainerWithUser({
    accessLevel,
    client,
    containerId: "folder-1",
    organizationId: "org-1",
    runtime,
    userId: "user-bob",
  });
}

describe("engineContainerShareWorkflow", () => {
  test("shareWithUser resolves rotated headKeyEpoch and active epoch encryption key (never hardcodes epoch 1 or root key)", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const bob = await createTestUserKeys();
    const aliceEpoch2Kem = generateKemSeedAndKeyPair();
    const aliceEpoch2PkB64 = bytesToBase64(aliceEpoch2Kem.publicKey);
    const aliceEpoch2Fp = await toFingerprint(aliceEpoch2Kem.publicKey);

    const harness = createShareWorkflowHarness({
      containerId: "folder-1",
      directoryUsers: [
        { signingKeyFingerprint: bob.signingFp, userId: "user-bob" },
      ],
      onWorkflow(kind, op, wfInput) {
        const isBob = Reflect.get(wfInput, "userId") === "user-bob";
        if (kind === "remoteOrgWorkflow" && op === "importVerifiedUser") {
          return {
            data: isBob
              ? bob.importData
              : {
                  encapsulationKeyFingerprint: aliceEpoch2Fp,
                  encapsulationPublicKey: bytesToBase64(
                    alice.encapsulationKeyPair.publicKey,
                  ),
                  signingKeyFingerprint: alice.signingFingerprint,
                  signingPublicKey: bytesToBase64(
                    alice.signingKeyPair.signingPublicKey,
                  ),
                },
            ok: true,
          };
        }
        if (kind === "remoteAuthWorkflow" && op === "deviceStateRead") {
          return {
            data: isBob
              ? makeDeviceStateData(
                  3,
                  "b".repeat(64),
                  bob.epochKemFp,
                  bob.epochKemPkB64,
                )
              : makeDeviceStateData(
                  2,
                  "a".repeat(64),
                  aliceEpoch2Fp,
                  aliceEpoch2PkB64,
                ),
            ok: true,
          };
        }
        return { data: { shared: true }, ok: true };
      },
    });

    expect(await shareWithBob(harness.client, alice.runtime, "write")).toBe(
      true,
    );
    const shareCmd = harness.commands.find(
      (c) => c.method === "remoteContainerMutation",
    );
    expect(shareCmd?.method).toBe("remoteContainerMutation");
    if (
      shareCmd?.method === "remoteContainerMutation" &&
      shareCmd.input.operation === "share"
    ) {
      expect(shareCmd.input.userTargets).toEqual([
        {
          keyFingerprint: aliceEpoch2Fp,
          publicKeyBase64: aliceEpoch2PkB64,
          userDeviceStateHash: "a".repeat(64),
          userId: "user-alice",
          userKeyEpoch: 2,
        },
        {
          keyFingerprint: bob.epochKemFp,
          publicKeyBase64: bob.epochKemPkB64,
          userDeviceStateHash: "b".repeat(64),
          userId: "user-bob",
          userKeyEpoch: 3,
        },
      ]);
    }
  });

  test("shareWithUser fails closed on getOrgReadModel failure or missing/null recipient directory fingerprint", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const hasRemoteCall = (cmds: ReadonlyArray<EngineClientCommand>) =>
      cmds.some(
        (c) =>
          c.method === "remoteOrgWorkflow" ||
          c.method === "remoteContainerMutation",
      );

    const errorHarness = createShareWorkflowHarness({
      containerId: "folder-1",
      onExtraCommand(cmd) {
        if (cmd.method === "getOrgReadModel") {
          throw new Error("org read model unavailable");
        }
        throw new Error(`Unexpected command: ${cmd.method}`);
      },
      onWorkflow() {
        throw new Error("must not call remote workflow after read-model error");
      },
    });
    expect(await shareWithBob(errorHarness.client, alice.runtime)).toBe(false);
    expect(hasRemoteCall(errorHarness.commands)).toBe(false);

    const nullFpHarness = createShareWorkflowHarness({
      containerId: "folder-1",
      directoryUsers: [{ signingKeyFingerprint: null, userId: "user-bob" }],
      onWorkflow() {
        throw new Error(
          "must not import recipient without verified directory fingerprint",
        );
      },
    });
    expect(await shareWithBob(nullFpHarness.client, alice.runtime)).toBe(false);
    expect(hasRemoteCall(nullFpHarness.commands)).toBe(false);
  });

  test("shareWithUser fails closed when deviceStateRead omits headKeyEpoch or caller target cannot resolve", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const bob = await createTestUserKeys();

    const missingEpochHarness = createShareWorkflowHarness({
      containerId: "folder-1",
      directoryUsers: [
        { signingKeyFingerprint: bob.signingFp, userId: "user-bob" },
      ],
      onWorkflow(kind) {
        if (kind === "remoteOrgWorkflow") {
          return { data: bob.importData, ok: true };
        }
        return {
          data: { headStateHash: "b".repeat(64), present: true },
          ok: true,
        };
      },
    });
    expect(await shareWithBob(missingEpochHarness.client, alice.runtime)).toBe(
      false,
    );
    expect(
      missingEpochHarness.commands.some(
        (c) => c.method === "remoteContainerMutation",
      ),
    ).toBe(false);

    const callerFailHarness = createShareWorkflowHarness({
      containerId: "folder-1",
      directoryUsers: [
        { signingKeyFingerprint: bob.signingFp, userId: "user-bob" },
      ],
      onWorkflow(kind, op, wfInput) {
        const isBob = Reflect.get(wfInput, "userId") === "user-bob";
        if (kind === "remoteOrgWorkflow" && op === "importVerifiedUser") {
          return isBob
            ? { data: bob.importData, ok: true }
            : { error: "caller device chain unavailable", ok: false };
        }
        return {
          data: makeDeviceStateData(
            2,
            "b".repeat(64),
            bob.epochKemFp,
            bob.epochKemPkB64,
          ),
          ok: true,
        };
      },
    });
    await expect(
      shareWithBob(callerFailHarness.client, alice.runtime),
    ).rejects.toThrow(/caller device chain unavailable/);
    expect(
      callerFailHarness.commands.some(
        (c) => c.method === "remoteContainerMutation",
      ),
    ).toBe(false);
  });

  test("shareWithGroup verifies group name, skips null-fingerprint directory users, parses policy head, and fails closed on mismatch", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const peerSigning = generateSigningSeedAndKeyPair();
    const peerSigningPkB64 = bytesToBase64(peerSigning.signingPublicKey);
    const peerSigningFp = await toFingerprint(peerSigning.signingPublicKey);
    const groupKem = generateKemSeedAndKeyPair();
    const groupKemB64 = bytesToBase64(groupKem.publicKey);
    const groupKemFp = await toFingerprint(groupKem.publicKey);

    let returnMalformedHead = false;
    const importedUserIds: string[] = [];
    const harness = createShareWorkflowHarness({
      containerId: "folder-2",
      onExtraCommand(cmd) {
        if (cmd.method === "getOrgReadModel") {
          return makeOrgReadModelResult({
            appliedCursor: "cursor-42",
            directoryUsers: [
              { signingKeyFingerprint: peerSigningFp, userId: "user-peer" },
              { signingKeyFingerprint: null, userId: "user-unpinned" },
            ],
            groups: [
              {
                groupId: "group-1",
                name: "Engineering",
                stateHash: "c".repeat(64),
              },
            ],
          });
        }
        throw new Error(`Unexpected command: ${cmd.method}`);
      },
      onWorkflow(kind, op, wfInput) {
        if (kind === "remoteOrgWorkflow" && op === "importVerifiedUser") {
          const uid = String(Reflect.get(wfInput, "userId") ?? "");
          importedUserIds.push(uid);
          return {
            data: {
              signingKeyFingerprint: peerSigningFp,
              signingPublicKey: peerSigningPkB64,
            },
            ok: true,
          };
        }
        if (kind === "remoteOrgWorkflow" && op === "loadPolicyHistory") {
          return {
            data: returnMalformedHead
              ? { head: { stateHash: "d".repeat(64) } }
              : {
                  head: {
                    encapsulationPublicKey: groupKemB64,
                    keyEpoch: 4,
                    keyFingerprint: groupKemFp,
                    memberUserIds: ["user-alice", "user-peer"],
                    stateHash: "c".repeat(64),
                    version: 5,
                  },
                },
            ok: true,
          };
        }
        return { data: { shared: true }, ok: true };
      },
    });

    const invokeGroupShare = (
      expectedGroupName: string,
      accessLevel: "read" | "write",
    ) =>
      runEngineShareContainerWithGroup({
        accessLevel,
        client: harness.client,
        containerId: "folder-2",
        expectedGroupName,
        groupId: "group-1",
        organizationId: "org-1",
        runtime: alice.runtime,
      });

    expect(await invokeGroupShare("Wrong Name", "read")).toBe(false);
    returnMalformedHead = true;
    expect(await invokeGroupShare("Engineering", "read")).toBe(false);
    expect(
      harness.commands.some((c) => c.method === "remoteContainerMutation"),
    ).toBe(false);

    returnMalformedHead = false;
    expect(await invokeGroupShare("Engineering", "write")).toBe(true);

    // Null-fingerprint directory user MUST NEVER be imported or added as signer!
    expect(importedUserIds).not.toContain("user-unpinned");

    const loadHistoryCmd = harness.commands.find(
      (c) =>
        c.method === "remoteOrgWorkflow" &&
        c.input.operation === "loadPolicyHistory",
    );
    if (
      loadHistoryCmd?.method === "remoteOrgWorkflow" &&
      loadHistoryCmd.input.operation === "loadPolicyHistory"
    ) {
      expect(loadHistoryCmd.input.pinnedStateHash).toBe("c".repeat(64));
      expect(loadHistoryCmd.input.signers).toHaveLength(2);
      expect(loadHistoryCmd.input.signers?.map((s) => s.userId)).not.toContain(
        "user-unpinned",
      );
    }

    const shareCmd = harness.commands.find(
      (c) => c.method === "remoteContainerMutation",
    );
    expect(shareCmd?.method).toBe("remoteContainerMutation");
    if (
      shareCmd?.method === "remoteContainerMutation" &&
      shareCmd.input.operation === "share"
    ) {
      expect(shareCmd.input.readModelCursor).toBe("cursor-42");
      expect(shareCmd.input.groupPolicies).toEqual([
        {
          encapsulationPublicKeyBase64: groupKemB64,
          keyEpoch: 4,
          keyFingerprint: groupKemFp,
          memberUserIds: ["user-alice", "user-peer"],
          principalId: "group-1",
          stateHash: "c".repeat(64),
          version: 5,
        },
      ]);
    }
  });
});
