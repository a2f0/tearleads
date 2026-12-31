import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { encodeBase64 } from "../engine-wasm/engineWasmCodec";
import { createEngineBillingProtoMethods } from "../engineProtoBillingClients";
import { isEngineSliceId, openNativeMemoryEngine } from "../native";
import {
  diffEngineSliceRevisions,
  dirtyEngineSlicesForMethod,
  indexEngineSliceRevisions,
} from "./engineSliceHelpers";

describe("@tearleads/core engine streaming backup, projection, and remote workflows", () => {
  test("round-trips multi-chunk streaming backup export, restore, and abort cleanup", () => {
    const blobKey = new Uint8Array(32).fill(0x2a);
    const src = openNativeMemoryEngine({
      blobEncryption: { key: blobKey, namespace: "ts-stream-ns" },
      runtimePeerSeed: "ts-stream-src",
    });
    const dst = openNativeMemoryEngine({
      blobEncryption: { key: blobKey, namespace: "ts-stream-ns" },
      runtimePeerSeed: "ts-stream-dst",
    });
    try {
      src.migrateSchema();
      src.upsertContainer({
        displayName: "Streamed",
        id: "ctr-ts-1",
        organizationId: "org-ts-1",
      });
      src.saveDocument({
        containerId: "ctr-ts-1",
        documentId: "srv-doc-ts-1",
        localId: "doc-ts-1",
        text: "chunked backup body ".repeat(100),
      });

      const started = src.beginBackupExport({
        allowUnencrypted: true,
        chunkSizeBytes: 1024,
        includeBlobs: false,
      });
      expect(started.chunkCount).toBeGreaterThanOrEqual(2);
      expect(started.totalBytes).toBeGreaterThan(1024);

      const chunks: Uint8Array[] = [];
      let totalRead = 0;
      for (;;) {
        const chunk = src.readBackupExportChunk(started.sessionId);
        chunks.push(chunk.bytes);
        totalRead += chunk.byteLength;
        expect(chunk.bytesRead).toBe(totalRead);
        if (chunk.chunkIndex === 0) {
          const retry0 = src.readBackupExportChunk(started.sessionId, 0);
          expect(retry0.bytes).toEqual(chunk.bytes);
          expect(retry0.bytesRead).toBe(totalRead);
        }
        if (chunk.done) {
          break;
        }
      }
      expect(totalRead).toBe(started.totalBytes);
      const doneExport = src.finishBackupExport(started.sessionId);
      expect(doneExport.completed).toBe(true);

      // Abort idempotency check.
      const toAbort = src.beginBackupExport({
        allowUnencrypted: true,
        chunkSizeBytes: 1024,
        includeBlobs: false,
      });
      expect(src.abortBackupSession(toAbort.sessionId).aborted).toBe(true);
      expect(src.abortBackupSession(toAbort.sessionId).aborted).toBe(false);

      // Restore into fresh engine and check slice-revision parity.
      dst.migrateSchema();
      const beforeRestore = indexEngineSliceRevisions(dst.listSliceRevisions());
      const restoreSession = dst.beginBackupRestore({
        allowUnencrypted: true,
        totalBytes: started.totalBytes,
      });
      chunks.forEach((bytes, idx) => {
        const appended = dst.appendBackupRestoreChunk(
          restoreSession.sessionId,
          bytes,
          idx,
        );
        expect(appended.chunkIndex).toBe(idx);
      });
      expect(
        diffEngineSliceRevisions(beforeRestore, dst.listSliceRevisions()),
      ).toEqual([]);

      const restored = dst.finishBackupRestore(restoreSession.sessionId);
      expect(restored.rowCount).toBeGreaterThan(0);
      const afterRestore = [
        ...diffEngineSliceRevisions(beforeRestore, dst.listSliceRevisions()),
      ].sort();
      expect(afterRestore).toEqual(
        dirtyEngineSlicesForMethod("finishBackupRestore")
          .filter(isEngineSliceId)
          .sort(),
      );
      expect(dst.readDocument("doc-ts-1").text).toBe(
        "chunked backup body ".repeat(100),
      );
    } finally {
      src.close();
      dst.close();
    }
  });

  test("executes projection, blame, local org/policy-journal, and dirty-slice parity", () => {
    const engine = openNativeMemoryEngine({ runtimePeerSeed: "ts-proj-seed" });
    try {
      engine.migrateSchema();
      engine.upsertContainer({
        displayName: "Projects",
        id: "ctr-p1",
        organizationId: "org-p1",
      });
      engine.saveDocument({
        containerId: "ctr-p1",
        documentId: "srv-p1",
        localId: "doc-p1",
        text: "initial text",
      });
      engine.saveDocument({
        containerId: "ctr-p1",
        documentId: "srv-p1",
        localId: "doc-p1",
        runtimePeerSeed: "ts-proj-seed-2",
        text: "initial text with edit",
      });

      const assertParity = (
        method: string,
        expected: ReadonlyArray<string>,
        fn: () => void,
      ) => {
        const before = indexEngineSliceRevisions(engine.listSliceRevisions());
        fn();
        const actual: ReadonlyArray<string> = [
          ...diffEngineSliceRevisions(before, engine.listSliceRevisions()),
        ].sort();
        expect({ actual, method }).toEqual({
          actual: [...expected].sort(),
          method,
        });
      };

      assertParity(
        "setContainerPrimaryDocument",
        dirtyEngineSlicesForMethod("setContainerPrimaryDocument"),
        () => {
          const updated = engine.setContainerPrimaryDocument({
            containerId: "ctr-p1",
            documentId: "srv-p1",
          });
          expect(updated.container.primaryDocumentId).toBe("srv-p1");
        },
      );

      assertParity(
        "inspectDocumentBlame",
        dirtyEngineSlicesForMethod("inspectDocumentBlame"),
        () => {
          const blame = engine.inspectDocumentBlame({ localId: "doc-p1" });
          expect(blame.stopCount).toBeGreaterThanOrEqual(2);
          expect(blame.stopIndex).toBe(blame.stopCount - 1);
          expect(blame.blame.textBlame?.totalCharacterCount).toBeGreaterThan(0);

          const first = engine.inspectDocumentBlame({
            localId: "doc-p1",
            stopIndex: 0,
          });
          expect(first.stopIndex).toBe(0);
        },
      );

      expect(
        engine.listRecoveryFolders({ currentOrganizationId: "org-p1" }),
      ).toEqual([]);
      expect(engine.listPendingDownloads()).toEqual([]);
      expect(engine.listDownloadHistory()).toEqual([]);
      assertParity(
        "clearDownloadHistory(false)",
        dirtyEngineSlicesForMethod("clearDownloadHistory", {
          cleared: false,
        }),
        () => {
          expect(engine.clearDownloadHistory()).toEqual({ cleared: false });
        },
      );
      expect(
        dirtyEngineSlicesForMethod("clearDownloadHistory", { cleared: true }),
      ).toEqual(["sync-queues"]);

      const explorer = engine.getSliceSnapshot("explorer", {
        organizationId: "org-p1",
      });
      expect(explorer.state.pendingDownloadCount).toBe(0);
      expect(explorer.state.recoveryFolderCount).toBe(0);

      const queues = engine.getSliceSnapshot("sync-queues");
      expect(queues.state.pendingDownloadCount).toBe(0);
      expect(queues.state.recoveryFolderCount).toBe(0);

      // Non-matching discard does not bump slices.
      assertParity(
        "discardRecoveryFolder(false)",
        dirtyEngineSlicesForMethod("discardRecoveryFolder", {
          discarded: false,
        }),
        () => {
          const res = engine.discardRecoveryFolder(
            "ctr-missing",
            "org-p1",
            "rev",
          );
          expect(res.discarded).toBe(false);
        },
      );

      // Local org usage & policy journal.
      const usage = engine.measureOrgDeviceDataUsage("org-p1");
      expect(usage.organizationId).toBe("org-p1");
      expect(usage.documents.documentCount).toBeGreaterThanOrEqual(1);

      const pubBytes = new Uint8Array(32).fill(0x44);
      const signingFingerprint = createHash("sha256")
        .update(pubBytes)
        .digest("hex");
      const signingPublicKeyBase64 = encodeBase64(pubBytes);
      const scope = {
        identityTrustDomain: "api.example",
        organizationId: "org-p1",
        signingFingerprint,
        userId: "u-1",
      };
      expect(
        engine.getPolicyJournalStatus(scope, signingPublicKeyBase64),
      ).toEqual({ status: "empty" });

      expect(() =>
        engine.abandonPolicyJournal({
          acknowledgeUnknownOutcome: false,
          expectedMutation: {
            groupId: "g-1",
            kind: "group-create",
            request: {},
          },
          scope,
          signingPublicKeyBase64,
        }),
      ).toThrow();

      assertParity(
        "abandonPolicyJournal(false)",
        dirtyEngineSlicesForMethod("abandonPolicyJournal", {
          abandoned: false,
        }),
        () => {
          expect(
            engine.abandonPolicyJournal({
              acknowledgeUnknownOutcome: true,
              expectedMutation: {
                groupId: "g-1",
                kind: "group-create",
                request: {},
              },
              scope,
              signingPublicKeyBase64,
            }).abandoned,
          ).toBe(false);
        },
      );

      assertParity(
        "discardUnreadablePolicyJournal(false)",
        dirtyEngineSlicesForMethod("discardUnreadablePolicyJournal", {
          discarded: false,
        }),
        () => {
          expect(
            engine.discardUnreadablePolicyJournal({
              acknowledgeUnknownOutcome: true,
              expectedRecordId: "rec-1",
              scope,
              signingPublicKeyBase64,
            }).discarded,
          ).toBe(false);
        },
      );
    } finally {
      engine.close();
    }
  });

  test("drives step-based remoteAuthWorkflow, remoteOrgWorkflow, and fail-closed remoteRootAdmin", () => {
    const engine = openNativeMemoryEngine({
      runtimePeerSeed: "ts-remote-seed",
    });
    try {
      engine.migrateSchema();
      engine.syncInit({
        apiOrigin: "https://api.example.test",
        deviceId: "dev-1",
        userId: "u-1",
      });
      const nowMs = Date.now();
      engine.syncSetSession({
        issuedAtMs: nowMs,
        loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-1" },
        token: "tok-1",
        userId: "u-1",
      });

      // Non-root remoteRootAdmin fails closed synchronously with zero HTTP effects.
      const denied = engine.remoteRootAdmin({
        isRoot: false,
        operation: "listJobs",
      });
      expect(denied.effects).toEqual([]);
      expect(denied.lastWorkflowResult).toMatchObject({
        errorCode: "root_access_required",
        kind: "remoteRootAdmin",
        ok: false,
        operation: "listJobs",
        status: 403,
      });

      const requireSendHttp = (
        status: ReturnType<typeof engine.syncStatus>,
      ) => {
        const eff = status.effects.find((e) => e.type === "sendHttp");
        if (eff?.type !== "sendHttp") {
          throw new Error("Expected sendHttp effect");
        }
        return eff;
      };

      // Step-driven remoteAuthWorkflow: listSessions.
      const sendEff = requireSendHttp(
        engine.remoteAuthWorkflow({ operation: "listSessions" }),
      );
      expect(sendEff.url.endsWith("/auth/sessions")).toBe(true);
      const sessionId = "a".repeat(64);
      const fp = "b".repeat(64);
      const listDone = engine.syncDeliverHttpResponse(sendEff.requestId, {
        body: new TextEncoder().encode(
          JSON.stringify({
            sessions: [
              {
                createdAt: "2026-04-01T00:00:00.000Z",
                id: sessionId,
                ipAddresses: ["127.0.0.1"],
                isCurrent: true,
                lastActiveAt: "2026-04-01T00:05:00.000Z",
                signingKeyFingerprint: fp,
              },
            ],
          }),
        ),
        headers: [{ name: "content-type", value: "application/json" }],
        status: 200,
      });
      expect(listDone.lastWorkflowResult?.ok).toBe(true);

      // Step-driven EngineBillingService/RemoteBillingWorkflow: changeStripePlan 503 -> { change: null }.
      const billing = createEngineBillingProtoMethods(engine.protoTransport());
      const billEff = requireSendHttp(
        billing.remoteBillingWorkflow({
          action: "changeStripePlan",
          currentSeatCount: 3,
          organizationId: "org-b1",
          priceId: "price_pro",
        }),
      );
      const billDone = engine.syncDeliverHttpResponse(billEff.requestId, {
        body: new TextEncoder().encode(
          JSON.stringify({ error: "stripe_unavailable" }),
        ),
        headers: [{ name: "content-type", value: "application/json" }],
        status: 503,
      });
      expect(billDone.lastWorkflowResult).toMatchObject({
        data: { change: null },
        kind: "remoteOrgWorkflow",
        ok: true,
        operation: "billing",
      });

      // Step-driven EngineBillingService/RemoteRootBillingAdmin fails closed for non-root.
      const rcDenied = billing.remoteRootBillingAdmin({
        disposition: "unmatched",
        isRoot: false,
        operation: "listRevenuecatEventsReport",
      });
      expect(rcDenied.effects).toEqual([]);
      expect(rcDenied.lastWorkflowResult).toMatchObject({
        errorCode: "root_access_required",
        kind: "remoteRootAdmin",
        ok: false,
        operation: "listRevenuecatEventsReport",
        status: 403,
      });

      // Sensitive workflow outputs (recoveryCodes) are stripped from broadcast
      // lastWorkflowResult and claimed once with the initiator's claimToken.
      const claimToken = "core-workflow-claim-token-0123456789";
      const regenEff = requireSendHttp(
        engine.remoteAuthWorkflow({
          claimToken,
          code: "123456",
          method: "totp",
          operation: "twoFactorRegenerateRecoveryCodes",
        }),
      );
      const regenDone = engine.syncDeliverHttpResponse(regenEff.requestId, {
        body: new TextEncoder().encode(
          JSON.stringify({ recoveryCodes: ["REC-1111", "REC-2222"] }),
        ),
        headers: [{ name: "content-type", value: "application/json" }],
        status: 200,
      });
      expect(regenDone.lastWorkflowResult).toMatchObject({
        data: {},
        kind: "remoteAuthWorkflow",
        ok: true,
        operation: "twoFactorRegenerateRecoveryCodes",
        requestId: regenEff.requestId,
        sensitiveResultAvailable: true,
      });
      expect(
        engine.takeRemoteWorkflowResult(
          regenEff.requestId,
          "wrong-claim-token-0000000000000000",
        ),
      ).toEqual({
        found: false,
        workflowId: regenEff.requestId,
      });
      const claimed = engine.takeRemoteWorkflowResult(
        regenEff.requestId,
        claimToken,
      );
      expect(claimed).toEqual({
        data: { recoveryCodes: ["REC-1111", "REC-2222"] },
        found: true,
        kind: "remoteAuthWorkflow",
        operation: "twoFactorRegenerateRecoveryCodes",
        workflowId: regenEff.requestId,
      });
      expect(
        engine.takeRemoteWorkflowResult(regenEff.requestId, claimToken),
      ).toEqual({
        found: false,
        workflowId: regenEff.requestId,
      });
    } finally {
      engine.close();
    }
  });
});
