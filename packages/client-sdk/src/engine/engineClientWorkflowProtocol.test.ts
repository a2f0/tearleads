import { describe, expect, test } from "bun:test";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/coLocatedRustEngineProtocol";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";

describe("EngineClient workflow read-only classification and worker protocol validation", () => {
  test("classifies read-only vs mutating workflow methods accurately", () => {
    for (const method of [
      "beginBackupExport",
      "readBackupExportChunk",
      "finishBackupExport",
      "beginBackupRestore",
      "appendBackupRestoreChunk",
      "abortBackupSession",
      "listRecoveryFolders",
      "listPendingDownloads",
      "inspectDocumentBlame",
      "measureOrgDeviceDataUsage",
      "getPolicyJournalStatus",
      "takeRemoteWorkflowResult",
    ] as const) {
      expect(ENGINE_READ_ONLY_METHODS.has(method)).toBe(true);
    }
    for (const method of [
      "finishBackupRestore",
      "setContainerPrimaryDocument",
      "discardRecoveryFolder",
      "abandonPolicyJournal",
      "discardUnreadablePolicyJournal",
      "remoteContainerMutation",
      "remoteAuthWorkflow",
      "remoteOrgWorkflow",
      "remoteRootAdmin",
    ] as const) {
      expect(ENGINE_READ_ONLY_METHODS.has(method)).toBe(false);
    }
  });

  test("validates worker protocol payloads for all 21 new workflow commands", () => {
    const scope = {
      identityTrustDomain: "api.example",
      organizationId: "org-1",
      signingFingerprint: "a".repeat(64),
      userId: "u-1",
    };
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
      {
        id: 12,
        method: "inspectDocumentBlame",
        params: { localId: "doc-1", stopIndex: 0 },
      },
      { id: 13, method: "measureOrgDeviceDataUsage", organizationId: "org-1" },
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
          callerKeys: {},
          operation: "create",
        },
        method: "remoteContainerMutation",
      },
      {
        id: 18,
        input: { operation: "listSessions" },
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
      { id: 21, method: "takeRemoteWorkflowResult", workflowId: 7 },
    ];
    for (const sample of validSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }

    const invalidSamples: unknown[] = [
      // Silent unencrypted beginBackupExport, zero totalBytes, negative chunkIndex, invalid workflowId.
      { id: 1, method: "beginBackupExport", options: { includeBlobs: false } },
      { id: 2, method: "readBackupExportChunk", sessionId: "" },
      {
        chunkIndex: -1,
        id: 12,
        method: "readBackupExportChunk",
        sessionId: "s-1",
      },
      { id: 10, method: "beginBackupRestore", options: { totalBytes: 0 } },
      { id: 11, method: "takeRemoteWorkflowResult", workflowId: 0 },
      {
        id: 3,
        method: "appendBackupRestoreChunk",
        bytes: "not-u8",
        sessionId: "s-1",
      },
      {
        id: 4,
        method: "setContainerPrimaryDocument",
        params: { containerId: "" },
      },
      {
        id: 13,
        method: "setContainerPrimaryDocument",
        params: { containerId: "c-1", runtimePeerSeed: "injected-seed" },
      },
      {
        id: 5,
        method: "inspectDocumentBlame",
        params: { localId: "d", stopIndex: -2 },
      },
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
});
