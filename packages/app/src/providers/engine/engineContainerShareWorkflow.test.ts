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

function createShareWorkflowHarness(input: {
  readonly containerId: string;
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
        return {
          kind: "orgReadModel",
          readModel: {
            appliedCursor: null,
            directoryUsers: [],
            groups: [],
          },
        } as unknown as EngineClientCommandResult;
      }
      throw new Error(`Unexpected command: ${cmd.method}`);
    },
    onWorkflow: input.onWorkflow,
  });
  return harness;
}

describe("engineContainerShareWorkflow", () => {
  test("shareWithUser resolves rotated headKeyEpoch and active epoch encryption key (never hardcodes epoch 1 or root key)", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const bobRootSigning = generateSigningSeedAndKeyPair();
    const bobRootKem = generateKemSeedAndKeyPair();
    const bobEpoch3Kem = generateKemSeedAndKeyPair();
    const bobEpoch3PkB64 = bytesToBase64(bobEpoch3Kem.publicKey);
    const bobEpoch3Fp = await toFingerprint(bobEpoch3Kem.publicKey);
    const bobRootKemFp = await toFingerprint(bobRootKem.publicKey);
    const aliceEpoch2Kem = generateKemSeedAndKeyPair();
    const aliceEpoch2PkB64 = bytesToBase64(aliceEpoch2Kem.publicKey);
    const aliceEpoch2Fp = await toFingerprint(aliceEpoch2Kem.publicKey);

    const harness = createShareWorkflowHarness({
      containerId: "folder-1",
      onWorkflow(kind, op, wfInput) {
        const isBob = Reflect.get(wfInput, "userId") === "user-bob";
        if (kind === "remoteOrgWorkflow" && op === "importVerifiedUser") {
          return {
            data: {
              encapsulationKeyFingerprint: isBob ? bobRootKemFp : aliceEpoch2Fp,
              encapsulationPublicKey: bytesToBase64(
                isBob
                  ? bobRootKem.publicKey
                  : alice.encapsulationKeyPair.publicKey,
              ),
              signingPublicKey: bytesToBase64(
                isBob
                  ? bobRootSigning.signingPublicKey
                  : alice.signingKeyPair.signingPublicKey,
              ),
            },
            ok: true,
          };
        }
        if (kind === "remoteAuthWorkflow" && op === "deviceStateRead") {
          return {
            data: {
              headKeyEpoch: isBob ? 3 : 2,
              headStateHash: isBob ? "b".repeat(64) : "a".repeat(64),
              headUserEncryptionKeyFingerprint: isBob
                ? bobEpoch3Fp
                : aliceEpoch2Fp,
              headUserEncryptionPublicKey: isBob
                ? bobEpoch3PkB64
                : aliceEpoch2PkB64,
              present: true,
            },
            ok: true,
          };
        }
        if (kind === "remoteContainerMutation") {
          return { data: { shared: true }, ok: true };
        }
        throw new Error(`Unexpected workflow: ${kind}:${op}`);
      },
    });

    expect(
      await runEngineShareContainerWithUser({
        accessLevel: "write",
        client: harness.client,
        containerId: "folder-1",
        organizationId: "org-1",
        runtime: alice.runtime,
        userId: "user-bob",
      }),
    ).toBe(true);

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
          keyFingerprint: bobEpoch3Fp,
          publicKeyBase64: bobEpoch3PkB64,
          userDeviceStateHash: "b".repeat(64),
          userId: "user-bob",
          userKeyEpoch: 3,
        },
      ]);
    }
  });

  test("shareWithUser fails closed when deviceStateRead omits headKeyEpoch or active epoch key", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const bobRootSigning = generateSigningSeedAndKeyPair();
    const bobRootKem = generateKemSeedAndKeyPair();
    const bobRootKemFp = await toFingerprint(bobRootKem.publicKey);

    const harness = createShareWorkflowHarness({
      containerId: "folder-1",
      onWorkflow(kind) {
        if (kind === "remoteOrgWorkflow") {
          return {
            data: {
              encapsulationKeyFingerprint: bobRootKemFp,
              encapsulationPublicKey: bytesToBase64(bobRootKem.publicKey),
              signingPublicKey: bytesToBase64(bobRootSigning.signingPublicKey),
            },
            ok: true,
          };
        }
        return {
          data: { headStateHash: "b".repeat(64), present: true },
          ok: true,
        };
      },
    });

    expect(
      await runEngineShareContainerWithUser({
        accessLevel: "read",
        client: harness.client,
        containerId: "folder-1",
        organizationId: "org-1",
        runtime: alice.runtime,
        userId: "user-bob",
      }),
    ).toBe(false);
    expect(
      harness.commands.some((c) => c.method === "remoteContainerMutation"),
    ).toBe(false);
  });

  test("shareWithUser fails closed when caller encryption target cannot be resolved", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const bobRootSigning = generateSigningSeedAndKeyPair();
    const bobRootKem = generateKemSeedAndKeyPair();
    const bobEpoch2Kem = generateKemSeedAndKeyPair();
    const bobEpoch2PkB64 = bytesToBase64(bobEpoch2Kem.publicKey);
    const bobEpoch2Fp = await toFingerprint(bobEpoch2Kem.publicKey);
    const bobRootKemFp = await toFingerprint(bobRootKem.publicKey);

    const harness = createShareWorkflowHarness({
      containerId: "folder-1",
      onWorkflow(kind, op, wfInput) {
        const isBob = Reflect.get(wfInput, "userId") === "user-bob";
        if (kind === "remoteOrgWorkflow" && op === "importVerifiedUser") {
          return isBob
            ? {
                data: {
                  encapsulationKeyFingerprint: bobRootKemFp,
                  encapsulationPublicKey: bytesToBase64(bobRootKem.publicKey),
                  signingPublicKey: bytesToBase64(
                    bobRootSigning.signingPublicKey,
                  ),
                },
                ok: true,
              }
            : { error: "caller device chain unavailable", ok: false };
        }
        return {
          data: {
            headKeyEpoch: 2,
            headStateHash: "b".repeat(64),
            headUserEncryptionKeyFingerprint: bobEpoch2Fp,
            headUserEncryptionPublicKey: bobEpoch2PkB64,
            present: true,
          },
          ok: true,
        };
      },
    });

    await expect(
      runEngineShareContainerWithUser({
        accessLevel: "read",
        client: harness.client,
        containerId: "folder-1",
        organizationId: "org-1",
        runtime: alice.runtime,
        userId: "user-bob",
      }),
    ).rejects.toThrow(/caller device chain unavailable/);
    expect(
      harness.commands.some((c) => c.method === "remoteContainerMutation"),
    ).toBe(false);
  });

  test("shareWithGroup verifies group name, collects directory signers, parses policy head, and fails closed on mismatch", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const peerSigning = generateSigningSeedAndKeyPair();
    const peerSigningPkB64 = bytesToBase64(peerSigning.signingPublicKey);
    const peerSigningFp = await toFingerprint(peerSigning.signingPublicKey);
    const groupKem = generateKemSeedAndKeyPair();
    const groupKemB64 = bytesToBase64(groupKem.publicKey);
    const groupKemFp = await toFingerprint(groupKem.publicKey);

    let returnMalformedHead = false;
    const harness = createShareWorkflowHarness({
      containerId: "folder-2",
      onExtraCommand(cmd) {
        if (cmd.method === "getOrgReadModel") {
          return {
            kind: "orgReadModel",
            readModel: {
              appliedCursor: "cursor-42",
              directoryUsers: [
                { signingKeyFingerprint: peerSigningFp, userId: "user-peer" },
              ],
              groups: [
                {
                  groupId: "group-1",
                  name: "Engineering",
                  stateHash: "c".repeat(64),
                },
              ],
            },
          } as unknown as EngineClientCommandResult;
        }
        throw new Error(`Unexpected command: ${cmd.method}`);
      },
      onWorkflow(kind, op) {
        if (kind === "remoteOrgWorkflow" && op === "importVerifiedUser") {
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
