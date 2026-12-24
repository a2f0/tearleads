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
  makeOrgReadModelResult,
  shareWithBob,
} from "../../../test/helpers/engineContainerShareWorkflowTestHarness";

describe("engineContainerShareWorkflow", () => {
  test("shareWithUser names the person and the signing device, and reads nothing itself", async () => {
    const alice = await createAuthorRuntime("user-alice", {
      enrolledDevice: true,
    });
    const harness = createShareWorkflowHarness({
      containerId: "folder-1",
      enrollment: alice.enrollment,
      onWorkflow: () => ({ data: { ack: {} }, ok: true }),
    });
    expect(await shareWithBob(harness.client, alice.runtime, "write")).toBe(
      true,
    );
    const asked = harness.commands.filter(
      ({ method }) =>
        method !== "getDeviceEnrollment" && method !== "syncInstallCredentials",
    );
    // The page names the device. Its key stays in the engine.
    expect(asked).toEqual([
      {
        input: {
          author: {
            organizationId: "org-1",
            signerDeviceId: "laptop-1",
            signerUserId: "user-alice",
            useEnrolledDeviceSigner: true,
          },
          containerId: "folder-1",
          operation: "share",
          recipient: {
            accessLevel: "write",
            kind: "user",
            userId: "user-bob",
          },
        },
        method: "remoteContainerMutation",
      },
    ]);
  });

  // Live sync goes on with these keys, and it is for the organization that the user is in.
  test("shareWithUser first gives the engine the keys that it lacks, for the open organization", async () => {
    const { runtime } = await createAuthorRuntime("user-alice");
    const harness = createShareWorkflowHarness({
      containerId: "folder-1",
      onWorkflow: () => ({ data: { ack: {} }, ok: true }),
    });
    await shareWithBob(harness.client, {
      ...runtime,
      auth: { ...runtime.auth, organizationId: "org-open" },
    });
    const [first, second] = harness.commands.filter(
      ({ method }) => method !== "getDeviceEnrollment",
    );
    expect(first).toMatchObject({
      credentials: {
        author: { organizationId: "org-open" },
        onlyIfMissing: true,
      },
      method: "syncInstallCredentials",
    });
    expect(second).toMatchObject({
      input: { author: { organizationId: "org-1" } },
      method: "remoteContainerMutation",
    });
  });

  test("shareWithUser says whom nobody vouches for, and why somebody was refused", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const shareAnswered = (data: Readonly<Record<string, unknown>>) =>
      shareWithBob(
        createShareWorkflowHarness({
          containerId: "folder-1",
          onWorkflow: () => ({ data, ok: true }),
        }).client,
        alice.runtime,
      );
    await expect(shareAnswered({ status: "unvouched" })).rejects.toBeInstanceOf(
      UnverifiedUserIdentityError,
    );
    await expect(
      shareAnswered({
        code: "bundle_fingerprint_mismatch",
        error: "substituted recipient identity",
        status: "refused",
      }),
    ).rejects.toThrow(/substituted recipient identity/);
    expect(await shareAnswered({ outcome: "already_so" })).toBe(true);
    await expect(shareAnswered({})).rejects.toThrow(/did not say/);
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
      shareCmd.input.operation === "share" &&
      shareCmd.input.projection !== undefined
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
