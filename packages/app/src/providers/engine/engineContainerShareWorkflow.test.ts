import { describe, expect, test } from "bun:test";
import {
  type EngineClientCommand,
  GroupShareNameMismatchError,
  UnverifiedUserIdentityError,
} from "@tearleads/client-sdk";
import { runEngineShareContainerWithGroup } from "@tearleads/client-sdk/engine-workflows";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createAuthorRuntime,
  createShareWorkflowHarness,
  createTestUserKeys,
  makeDeviceStateData,
  makeOrgReadModelResult,
  shareWithBob,
} from "../../../test/helpers/engineContainerShareWorkflowTestHarness";

describe("engineContainerShareWorkflow", () => {
  test("shareWithUser resolves rotated headKeyEpoch, active epoch key, and pins root key when enrolled device signs", async () => {
    const alice = await createAuthorRuntime("user-alice", {
      enrolledDevice: true,
    });
    const bob = await createTestUserKeys();
    const aliceEpoch2Kem = generateKemSeedAndKeyPair();
    const aliceEpoch2PkB64 = bytesToBase64(aliceEpoch2Kem.publicKey);
    const aliceEpoch2Fp = await toFingerprint(aliceEpoch2Kem.publicKey);
    const expectedFpsByUser = new Map<string, string | undefined>();

    const harness = createShareWorkflowHarness({
      containerId: "folder-1",
      directoryUsers: [
        { signingKeyFingerprint: bob.signingFp, userId: "user-bob" },
      ],
      enrollment: alice.enrollment,
      onWorkflow(kind, op, wfInput) {
        const uid = String(Reflect.get(wfInput, "userId") ?? "");
        const isBob = uid === "user-bob";
        if (kind === "remoteOrgWorkflow" && op === "verifyRosterRecipient") {
          return { data: { status: "verified" }, ok: true };
        }
        if (kind === "remoteOrgWorkflow" && op === "importVerifiedUser") {
          const expectedFp = Reflect.get(
            wfInput,
            "expectedSigningKeyFingerprint",
          );
          expectedFpsByUser.set(
            uid,
            typeof expectedFp === "string" ? expectedFp : undefined,
          );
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
    expect(expectedFpsByUser.get("user-alice")).toBe(alice.signingFingerprint);
    expect(expectedFpsByUser.get("user-alice")).not.toBe(
      alice.deviceFingerprint,
    );
    expect(expectedFpsByUser.get("user-bob")).toBe(bob.signingFp);
    const shareCmd = harness.commands.find(
      (c) => c.method === "remoteContainerMutation",
    );
    expect(shareCmd?.method).toBe("remoteContainerMutation");
    if (
      shareCmd?.method === "remoteContainerMutation" &&
      shareCmd.input.operation === "share"
    ) {
      // The page names the device. Its key stays in the engine.
      expect(shareCmd.input.author).toEqual({
        organizationId: "org-1",
        signerDeviceId: "laptop-1",
        signerUserId: "user-alice",
        useEnrolledDeviceSigner: true,
      });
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
      onWorkflow(kind, op) {
        if (kind === "remoteOrgWorkflow" && op === "verifyRosterRecipient") {
          return { data: { status: "verified" }, ok: true };
        }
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
        if (kind === "remoteOrgWorkflow" && op === "verifyRosterRecipient") {
          return { data: { status: "verified" }, ok: true };
        }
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

  test("shareWithUser refuses unvouched or tampered recipients before mutating grants", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const bob = await createTestUserKeys();

    const unvouchedHarness = createShareWorkflowHarness({
      containerId: "folder-1",
      directoryUsers: [
        { signingKeyFingerprint: bob.signingFp, userId: "user-bob" },
      ],
      onWorkflow(kind, op) {
        if (kind === "remoteOrgWorkflow" && op === "verifyRosterRecipient") {
          return { data: { status: "unvouched" }, ok: true };
        }
        throw new Error(`Unexpected workflow: ${kind}:${op}`);
      },
    });
    await expect(
      shareWithBob(unvouchedHarness.client, alice.runtime),
    ).rejects.toBeInstanceOf(UnverifiedUserIdentityError);
    expect(
      unvouchedHarness.commands.some(
        (c) => c.method === "remoteContainerMutation",
      ),
    ).toBe(false);

    const refusedHarness = createShareWorkflowHarness({
      containerId: "folder-1",
      directoryUsers: [
        { signingKeyFingerprint: bob.signingFp, userId: "user-bob" },
      ],
      onWorkflow(kind, op) {
        if (kind === "remoteOrgWorkflow" && op === "verifyRosterRecipient") {
          return {
            data: {
              code: "bundle_fingerprint_mismatch",
              error: "substituted recipient identity",
              status: "refused",
            },
            ok: true,
          };
        }
        throw new Error(`Unexpected workflow: ${kind}:${op}`);
      },
    });
    await expect(
      shareWithBob(refusedHarness.client, alice.runtime),
    ).rejects.toThrow(/substituted recipient identity/);
    expect(
      refusedHarness.commands.some(
        (c) => c.method === "remoteContainerMutation",
      ),
    ).toBe(false);
  });

  test("shareWithGroup verifies group name, uses root policy signer on enrolled device, skips unpinned users, and parses policy head", async () => {
    const alice = await createAuthorRuntime("user-alice", {
      enrolledDevice: true,
    });
    const peerSigning = generateSigningSeedAndKeyPair();
    const peerSigningPkB64 = bytesToBase64(peerSigning.signingPublicKey);
    const peerSigningFp = await toFingerprint(peerSigning.signingPublicKey);
    const groupKem = generateKemSeedAndKeyPair();
    const groupKemB64 = bytesToBase64(groupKem.publicKey);
    const groupKemFp = await toFingerprint(groupKem.publicKey);

    let returnMalformedHead = false;
    let groupRole = "admins";
    const importedUserIds: string[] = [];
    const recordedIncidents: Array<
      Extract<
        EngineClientCommand,
        { readonly method: "recordSecurityIncident" }
      >["input"]
    > = [];
    const harness = createShareWorkflowHarness({
      containerId: "folder-2",
      enrollment: alice.enrollment,
      onExtraCommand(cmd) {
        if (cmd.method === "recordSecurityIncident") {
          recordedIncidents.push(cmd.input);
          return { incident: null, kind: "securityIncidentRecorded" };
        }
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
        if (kind === "remoteOrgWorkflow" && op === "verifyRosterRecipient") {
          return { data: { status: "verified" }, ok: true };
        }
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
              ? { groupRole, head: { stateHash: "d".repeat(64) } }
              : {
                  groupRole,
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
        apiBaseUrl: "https://api.tearleads.test",
        client: harness.client,
        containerId: "folder-2",
        expectedGroupName,
        groupId: "group-1",
        organizationId: "org-1",
        runtime: alice.runtime,
      });

    // The server's list calls the group "Engineering". Only the role that the
    // organization signed counts, or else a name signed for the group.
    await expect(
      invokeGroupShare("Engineering", "read"),
    ).rejects.toBeInstanceOf(GroupShareNameMismatchError);
    groupRole = "members";
    await expect(invokeGroupShare("Admins", "read")).rejects.toBeInstanceOf(
      GroupShareNameMismatchError,
    );
    expect(recordedIncidents).toEqual([
      {
        code: "object_mismatch",
        objectId: "folder-2",
        objectKind: "container",
        operation: "container.share.group",
        organizationId: "org-1",
        trustDomain: "https://api.tearleads.test",
      },
      {
        code: "object_mismatch",
        objectId: "folder-2",
        objectKind: "container",
        operation: "container.share.group",
        organizationId: "org-1",
        trustDomain: "https://api.tearleads.test",
      },
    ]);
    groupRole = "custom";
    expect(await invokeGroupShare("Admins", "read")).toBe(false);
    expect(await invokeGroupShare("Engineering", "read")).toBe(false);
    groupRole = "admins";
    returnMalformedHead = true;
    expect(await invokeGroupShare("Admins", "read")).toBe(false);
    expect(recordedIncidents).toHaveLength(2);
    expect(
      harness.commands.some((c) => c.method === "remoteContainerMutation"),
    ).toBe(false);

    returnMalformedHead = false;
    expect(await invokeGroupShare("Admins", "write")).toBe(true);

    // Directory users MUST NEVER be imported or pinned before policy history verification!
    expect(importedUserIds).toEqual([]);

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
      const aliceRootSigner = loadHistoryCmd.input.signers?.find(
        (s) =>
          s.userId === "user-alice" &&
          s.signingKeyFingerprint === alice.signingFingerprint,
      );
      expect(aliceRootSigner?.signingPublicKeyBase64).toBe(
        bytesToBase64(alice.signingKeyPair.signingPublicKey),
      );
      expect(
        loadHistoryCmd.input.signers?.some(
          (s) =>
            s.userId === "user-alice" &&
            s.signingKeyFingerprint !== alice.signingFingerprint,
        ),
      ).toBe(true);
      expect(loadHistoryCmd.input.signers?.map((s) => s.userId)).not.toContain(
        "user-peer",
      );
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
