import { describe, expect, test } from "bun:test";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import { dirtySlicesForRustCommand } from "../sqlite/engine-worker/coLocatedRustPushHub";
import { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { dispatchAsyncWorkflowCommand } from "../sqlite/engine-worker/dispatch/coLocatedRustAsyncWorkflowDispatch";
import { createRunnerDispatchSync } from "../sqlite/engine-worker/dispatch/coLocatedRustDispatchSync";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/protocol/coLocatedRustEngineProtocol";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";

describe("EngineClient workflow read-only classification and worker protocol validation", () => {
  test("classifies read-only vs mutating workflow methods accurately", () => {
    const readOnlyMethods = [
      "openIdentity",
      "closeIdentity",
      "beginBackupExport",
      "readBackupExportChunk",
      "finishBackupExport",
      "beginBackupRestore",
      "appendBackupRestoreChunk",
      "abortBackupSession",
      "listRecoveryFolders",
      "listPendingDownloads",
      "listDownloadHistory",
      "listBlobAttribution",
      "listContainerAttribution",
      "listDocumentAttribution",
      "inspectDocumentBlame",
      "measureOrgDeviceDataUsage",
      "getPolicyJournalStatus",
      "takeRemoteWorkflowResult",
    ] as const;
    const mutatingMethods = [
      "finishBackupRestore",
      "setContainerPrimaryDocument",
      "discardRecoveryFolder",
      "clearDownloadHistory",
      "clearRemoteSyncState",
      "abandonPolicyJournal",
      "discardUnreadablePolicyJournal",
      "remoteContainerMutation",
      "remoteAuthWorkflow",
      "remoteOrgWorkflow",
      "remoteRootAdmin",
      "remoteBillingWorkflow",
      "remoteRootBillingAdmin",
    ] as const;
    expect(readOnlyMethods.every((m) => ENGINE_READ_ONLY_METHODS.has(m))).toBe(
      true,
    );
    expect(mutatingMethods.some((m) => ENGINE_READ_ONLY_METHODS.has(m))).toBe(
      false,
    );
  });

  test("validates worker protocol payloads for each workflow command", () => {
    const scope = {
      identityTrustDomain: "api.example",
      organizationId: "org-1",
      signingFingerprint: "a".repeat(64),
      userId: "u-1",
    };
    const req = (id: number, method: string, params: unknown) => ({
      id,
      method,
      params,
    });
    const validSamples: unknown[] = [
      {
        id: 1,
        method: "beginBackupExport",
        options: { allowUnencrypted: true, chunkSizeBytes: 4096 },
      },
      { id: 2, method: "readBackupExportChunk", sessionId: "s-1" },
      {
        chunkIndex: 0,
        id: 22,
        method: "readBackupExportChunk",
        sessionId: "s-1",
      },
      { id: 3, method: "finishBackupExport", sessionId: "s-1" },
      {
        id: 4,
        method: "beginBackupRestore",
        options: { allowUnencrypted: true, totalBytes: 128 },
      },
      {
        bytes: new Uint8Array([1, 2, 3]),
        chunkIndex: 0,
        id: 5,
        method: "appendBackupRestoreChunk",
        sessionId: "s-1",
      },
      { id: 6, method: "finishBackupRestore", sessionId: "s-1" },
      { id: 7, method: "abortBackupSession", sessionId: "s-1" },
      {
        id: 8,
        method: "setContainerPrimaryDocument",
        params: { containerId: "c-1", documentId: "d-1" },
      },
      {
        accessibleOrganizationIds: ["org-1"],
        currentOrganizationId: "org-1",
        id: 9,
        method: "listRecoveryFolders",
      },
      {
        containerId: "c-1",
        expectedRevision: "rev-1",
        id: 10,
        method: "discardRecoveryFolder",
        organizationId: "org-1",
      },
      { id: 11, method: "listPendingDownloads" },
      { id: 111, method: "listDownloadHistory" },
      { id: 112, method: "clearDownloadHistory" },
      {
        id: 113,
        input: {
          attachments: [
            {
              byteLength: 10,
              contentSha256: "a".repeat(64),
              name: "file.txt",
              slotId: "slot-1",
            },
          ],
          documentId: "doc-1",
          localId: "local-1",
          operation: "recoverDetachedAttachments",
        },
        method: "remoteContainerMutation",
      },
      req(119, "listBlobAttribution", { blobId: "blob-1" }),
      req(121, "listContainerAttribution", { containerId: "container-1" }),
      req(120, "listDocumentAttribution", { localId: "doc-1" }),
      req(12, "inspectDocumentBlame", { localId: "doc-1", stopIndex: 0 }),
      { id: 13, method: "measureOrgDeviceDataUsage", organizationId: "org-1" },
      {
        id: 131,
        method: "clearRemoteSyncState",
        params: {
          organizationId: "org-1",
          replacement: {
            identityTrustDomain: "https://api.example",
            organizationId: "org-2",
            rootContainerId: "root-2",
            userId: "user-1",
          },
        },
      },
      {
        id: 14,
        method: "getPolicyJournalStatus",
        scope,
        signingPublicKeyBase64: "AAAA",
      },
      {
        id: 15,
        method: "abandonPolicyJournal",
        params: {
          acknowledgeUnknownOutcome: true,
          expectedMutation: {
            groupId: "g-1",
            kind: "group-create",
            request: {},
          },
          scope,
          signingPublicKeyBase64: "AAAA",
        },
      },
      {
        id: 16,
        method: "discardUnreadablePolicyJournal",
        params: {
          acknowledgeUnknownOutcome: true,
          expectedRecordId: "rec-1",
          scope,
          signingPublicKeyBase64: "AAAA",
        },
      },
      {
        id: 17,
        input: {
          author: {
            organizationId: "org-1",
            signerDeviceId: "dev-1",
            signerPublicKeyBase64: "AAAA",
            signerSecretKeyBase64: "BBBB",
            signerUserId: "u-1",
          },
          containerId: "folder-1",
          operation: "revoke",
          subjectId: "u-2",
        },
        method: "remoteContainerMutation",
      },
      {
        id: 18,
        input: { operation: "listSessions" },
        method: "remoteAuthWorkflow",
      },
      {
        id: 23,
        input: {
          actor: {
            deviceId: "dev-1",
            encapsulationSecretKeyBase64: "AAAA",
            kind: "device",
            signingSecretKeyBase64: "BBBB",
          },
          descriptor: { os: "iPadOS 19", platform: "ios" },
          operation: "updateDeviceDescriptor",
          rootRecoveryPublicKeyBase64: "CCCC",
          rootSigningPublicKeyBase64: "DDDD",
          targetDeviceId: "dev-2",
          userId: "u-1",
        },
        method: "remoteAuthWorkflow",
      },
      {
        id: 19,
        input: {
          operation: "syncReadModel",
          organizationId: "org-1",
          requesterUserId: "u-1",
        },
        method: "remoteOrgWorkflow",
      },
      {
        id: 20,
        input: { isRoot: true, operation: "listJobs" },
        method: "remoteRootAdmin",
      },
      {
        id: 24,
        input: { action: "getStatus", organizationId: "org-1" },
        method: "remoteBillingWorkflow",
      },
      {
        id: 25,
        input: {
          action: "createStripeCheckout",
          claimToken: "initiator-nonce-0123456789abcdef",
          organizationId: "org-1",
          priceId: "price_1",
        },
        method: "remoteBillingWorkflow",
      },
      {
        id: 26,
        input: { isRoot: true, operation: "listRevenuecatEventsReport" },
        method: "remoteRootBillingAdmin",
      },
      {
        claimToken: "initiator-nonce-0123456789abcdef",
        id: 21,
        method: "takeRemoteWorkflowResult",
        workflowId: 7,
      },
    ];
    for (const sample of validSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }

    const invalidSamples: unknown[] = [
      // Silent unencrypted beginBackupExport, zero totalBytes, negative chunkIndex, invalid workflowId/claimToken.
      { id: 1, method: "beginBackupExport", options: { includeBlobs: false } },
      { id: 2, method: "readBackupExportChunk", sessionId: "" },
      {
        chunkIndex: -1,
        id: 12,
        method: "readBackupExportChunk",
        sessionId: "s-1",
      },
      { id: 10, method: "beginBackupRestore", options: { totalBytes: 0 } },
      {
        claimToken: "initiator-nonce-0123456789abcdef",
        id: 11,
        method: "takeRemoteWorkflowResult",
        workflowId: 0,
      },
      {
        claimToken: "too-short",
        id: 14,
        method: "takeRemoteWorkflowResult",
        workflowId: 7,
      },
      {
        id: 15,
        input: { claimToken: "short", operation: "listSessions" },
        method: "remoteAuthWorkflow",
      },
      {
        id: 17,
        input: { operation: "twoFactorSetup" },
        method: "remoteAuthWorkflow",
      },
      {
        id: 18,
        input: {
          action: "createStripeCheckout",
          operation: "billing",
        },
        method: "remoteOrgWorkflow",
      },
      {
        id: 27,
        input: {
          action: "createStripeCheckout",
          organizationId: "org-1",
          priceId: "price_1",
        },
        method: "remoteBillingWorkflow",
      },
      {
        id: 28,
        input: {
          isRoot: true,
          operation: "listRevenuecatEventsReport",
        },
        method: "remoteRootAdmin",
      },
      {
        id: 29,
        input: {
          isRoot: true,
          operation: "listJobs",
        },
        method: "remoteRootBillingAdmin",
      },
      {
        claimToken: "non-ascii-éééééééééééééé",
        id: 19,
        method: "takeRemoteWorkflowResult",
        workflowId: 7,
      },
      {
        id: 3,
        method: "appendBackupRestoreChunk",
        bytes: "not-u8",
        sessionId: "s-1",
      },
      req(4, "setContainerPrimaryDocument", { containerId: "" }),
      req(13, "setContainerPrimaryDocument", {
        containerId: "c-1",
        runtimePeerSeed: "injected-seed",
      }),
      req(50, "listBlobAttribution", {}),
      req(51, "listBlobAttribution", { blobId: "" }),
      req(52, "listContainerAttribution", { containerId: "" }),
      req(5, "inspectDocumentBlame", { localId: "d", stopIndex: -2 }),
      { id: 6, method: "remoteAuthWorkflow", input: { operation: "bogus" } },
      { id: 7, method: "remoteOrgWorkflow", input: { operation: "bogus" } },
      { id: 8, method: "remoteRootAdmin", input: { operation: "listJobs" } },
      {
        id: 9,
        method: "remoteRootAdmin",
        input: { isRoot: true, operation: "bogus" },
      },
    ];
    for (const sample of invalidSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
    }
  });

  test("maps conditional dirty slices in coLocatedRustPushHub for recovery and policy journal commands", () => {
    const scope = {
      identityTrustDomain: "api.example",
      organizationId: "org-1",
      signingFingerprint: "a".repeat(64),
      userId: "u-1",
    };
    const discardRecovery = {
      containerId: "c-1",
      expectedRevision: "r-1",
      method: "discardRecoveryFolder" as const,
      organizationId: "org-1",
    };
    expect(
      dirtySlicesForRustCommand(discardRecovery, {
        kind: "recoveryFolderDiscarded",
        result: { containerId: "c-1", discarded: true },
      }),
    ).toContain("explorer");
    expect(
      dirtySlicesForRustCommand(discardRecovery, {
        kind: "recoveryFolderDiscarded",
        result: { containerId: "c-1", discarded: false },
      }),
    ).toEqual([]);

    const abandonJournal = {
      method: "abandonPolicyJournal" as const,
      params: {
        acknowledgeUnknownOutcome: true,
        expectedMutation: {
          groupId: "g-1",
          kind: "group-create" as const,
          request: {},
        },
        scope,
        signingPublicKeyBase64: "AAAA",
      },
    };
    expect(
      dirtySlicesForRustCommand(abandonJournal, {
        abandoned: true,
        kind: "policyJournalAbandoned",
      }),
    ).toContain("org-manager");
    expect(
      dirtySlicesForRustCommand(abandonJournal, {
        abandoned: false,
        kind: "policyJournalAbandoned",
      }),
    ).toEqual([]);
    const discardUnreadable = {
      method: "discardUnreadablePolicyJournal" as const,
      params: {
        acknowledgeUnknownOutcome: true,
        expectedRecordId: "rec-1",
        scope,
        signingPublicKeyBase64: "AAAA",
      },
    };
    const discardSlices = (discarded: boolean) =>
      dirtySlicesForRustCommand(discardUnreadable, {
        discarded,
        kind: "policyJournalDiscarded",
      });
    expect(discardSlices(true)).toContain("org-manager");
    expect(discardSlices(false)).toEqual([]);
    const billingCmds = [
      {
        input: { action: "getStatus" as const, organizationId: "org-1" },
        method: "remoteBillingWorkflow" as const,
      },
      {
        input: {
          isRoot: true,
          operation: "listRevenuecatEventsReport" as const,
        },
        method: "remoteRootBillingAdmin" as const,
      },
    ];
    for (const cmd of billingCmds)
      expect(dirtySlicesForRustCommand(cmd)).toContain("sync-queues");
  });

  test.if(isNativeLibraryAvailable())(
    "wires coLocatedRustAsyncWorkflowDispatch applyStatus directly into CoLocatedRustSyncEffectRunner",
    async () => {
      const engine = openNativeMemoryEngine();
      const observedStatuses: unknown[] = [];
      const runner = new CoLocatedRustSyncEffectRunner(
        {
          runSerializedSyncCallback: (fn) =>
            Promise.resolve(fn(engine)).then(() => {}),
        },
        { onSyncStatus: (st) => observedStatuses.push(st) },
      );
      try {
        engine.migrateSchema();
        engine.syncInit({
          apiOrigin: "https://api.example",
          deviceId: "d-1",
          userId: "u-1",
        });
        const nowMs = Date.now();
        engine.syncSetSession({
          issuedAtMs: nowMs,
          loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-1" },
          token: "tok-1",
          userId: "u-1",
        });
        const res = await dispatchAsyncWorkflowCommand(
          engine,
          {
            input: { isRoot: false, operation: "listJobs" },
            method: "remoteRootAdmin",
          },
          createRunnerDispatchSync(engine, runner),
        );
        expect(res.kind).toBe("syncStatus");
        expect(observedStatuses.length).toBe(1);
      } finally {
        runner.stop();
        engine.close();
      }
    },
  );
});
