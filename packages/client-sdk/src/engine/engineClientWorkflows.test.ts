import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import type { CoLocatedSyncNetworkOptions } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
  type EngineClientCommandResult,
  type EngineWasmSyncStatus,
} from "./index";

const hasNative = isNativeLibraryAvailable();

function findSendHttpRequestId(
  result: EngineClientCommandResult,
): number | undefined {
  return result.kind === "syncStatus"
    ? result.status.effects.find((e) => e.type === "sendHttp")?.requestId
    : undefined;
}

function expectRootAccessDenied(result: EngineClientCommandResult): void {
  expect(result.kind).toBe("syncStatus");
  if (result.kind === "syncStatus") {
    expect(result.status.lastWorkflowResult).toMatchObject({
      errorCode: "root_access_required",
      ok: false,
      status: 403,
    });
  }
}

async function waitFor<T>(
  predicate: () => T | undefined,
  timeoutMs = 3_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val !== undefined) {
      return val;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe.if(hasNative)(
  "EngineClient direct and remote transports execute new workflows end to end",
  () => {
    test("drives streaming backup, projection invalidation, and step-driven remote workflows over DirectEngineTransport", async () => {
      const blobEncryption = {
        key: new Uint8Array(32).fill(0x5a),
        namespace: "sdk-wf-ns",
      };
      const srcHost = openNativeMemoryEngine({
        blobEncryption,
        runtimePeerSeed: "sdk-wf-src",
      });
      const dstHost = openNativeMemoryEngine({
        blobEncryption,
        runtimePeerSeed: "sdk-wf-dst",
      });
      const statuses: EngineWasmSyncStatus[] = [];
      const fetchCalls: string[] = [];
      const fetchImpl: NonNullable<
        CoLocatedSyncNetworkOptions["fetchImpl"]
      > = async (input) => {
        const url = typeof input === "string" ? input : String(input);
        fetchCalls.push(url);
        const body = url.endsWith("/auth/sessions")
          ? {
              sessions: [
                {
                  createdAt: "2026-04-01T00:00:00.000Z",
                  id: "a".repeat(64),
                  ipAddresses: ["127.0.0.1"],
                  isCurrent: true,
                  lastActiveAt: "2026-04-01T00:05:00.000Z",
                  signingKeyFingerprint: "b".repeat(64),
                },
              ],
            }
          : url.endsWith("/auth/two-factor/recovery-codes")
            ? { recoveryCodes: ["REC-ALPHA", "REC-BETA"] }
            : url.endsWith("/billing/management-url")
              ? { managementUrl: "https://stripe.test/portal" }
              : url.includes("/root/reports/revenuecat-events")
                ? { events: [], nextCursor: null }
                : { generatedAt: "2026-04-01T00:00:00.000Z", jobs: [] };
        return new Response(JSON.stringify(body), {
          headers: { "content-type": "application/json" },
          status: 200,
        });
      };

      const srcClient = createEngineClient(
        createDirectEngineTransport(srcHost, {
          closeHostOnClose: true,
          syncNetwork: { fetchImpl },
        }),
      );
      const dstClient = createEngineClient(
        createDirectEngineTransport(dstHost, { closeHostOnClose: true }),
      );
      try {
        srcClient.onSyncStatus((status) => statuses.push(status));
        await srcClient.dispatch({ method: "migrateSchema" });
        await srcClient.dispatch({
          method: "upsertContainer",
          params: {
            displayName: "Primary Folder",
            id: "ctr-wf",
            organizationId: "org-wf",
          },
        });
        await srcClient.dispatch({
          method: "saveDocument",
          params: {
            containerId: "ctr-wf",
            documentId: "srv-wf-1",
            localId: "doc-wf-1",
            text: "engine client workflow text ".repeat(60),
          },
        });

        // Subscribe to explorer and confirm setContainerPrimaryDocument invalidates it.
        let explorerNotifies = 0;
        const unsub = srcClient.subscribe(
          "explorer",
          () => {
            explorerNotifies += 1;
          },
          { organizationId: "org-wf" },
        );
        await waitFor(() => {
          const snap = srcClient.getSnapshot("explorer", {
            organizationId: "org-wf",
          });
          return snap.status === "ready" ? snap : undefined;
        });
        const beforeNotifies = explorerNotifies;
        const prim = await srcClient.dispatch({
          method: "setContainerPrimaryDocument",
          params: { containerId: "ctr-wf", documentId: "srv-wf-1" },
        });
        expect(prim.kind).toBe("containerPrimaryDocumentUpdated");
        await waitFor(() =>
          explorerNotifies > beforeNotifies ? true : undefined,
        );
        unsub();

        // Streaming backup export from srcClient -> restore into dstClient.
        const expStart = await srcClient.dispatch({
          method: "beginBackupExport",
          options: {
            allowUnencrypted: true,
            chunkSizeBytes: 1024,
            includeBlobs: false,
          },
        });
        if (expStart.kind !== "backupExportStarted") {
          throw new Error(`Unexpected kind ${expStart.kind}`);
        }
        const chunks: Uint8Array[] = [];
        for (;;) {
          const ch = await srcClient.dispatch({
            method: "readBackupExportChunk",
            sessionId: expStart.result.sessionId,
          });
          if (ch.kind !== "backupExportChunk") {
            throw new Error(`Unexpected kind ${ch.kind}`);
          }
          chunks.push(ch.result.bytes);
          if (ch.result.done) {
            break;
          }
        }
        await srcClient.dispatch({
          method: "finishBackupExport",
          sessionId: expStart.result.sessionId,
        });

        await dstClient.dispatch({ method: "migrateSchema" });
        const restStart = await dstClient.dispatch({
          method: "beginBackupRestore",
          options: {
            allowUnencrypted: true,
            totalBytes: expStart.result.totalBytes,
          },
        });
        if (restStart.kind !== "backupRestoreStarted") {
          throw new Error(`Unexpected kind ${restStart.kind}`);
        }
        for (let i = 0; i < chunks.length; i += 1) {
          const bytes = chunks[i];
          if (!bytes) continue;
          await dstClient.dispatch({
            bytes,
            chunkIndex: i,
            method: "appendBackupRestoreChunk",
            sessionId: restStart.result.sessionId,
          });
        }
        const restored = await dstClient.dispatch({
          method: "finishBackupRestore",
          sessionId: restStart.result.sessionId,
        });
        expect(restored.kind).toBe("backupRestored");

        // Drive remoteAuthWorkflow + remoteRootAdmin through syncNetwork.fetchImpl.
        const nowMs = Date.now();
        await srcClient.dispatch({
          config: {
            apiOrigin: "https://api.example.test",
            deviceId: "dev-wf",
            userId: "u-wf",
          },
          initialCrawl: false,
          method: "syncStart",
          session: {
            issuedAtMs: nowMs,
            loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-wf" },
            token: "tok-wf",
            userId: "u-wf",
          },
        });
        const sessStart = await srcClient.dispatch({
          input: { operation: "listSessions" },
          method: "remoteAuthWorkflow",
        });
        const sessWfId = findSendHttpRequestId(sessStart);
        const sessionsDone = await waitFor(() =>
          statuses.find((s) => s.lastWorkflowResult?.requestId === sessWfId),
        );
        expect(sessionsDone.lastWorkflowResult?.ok).toBe(true);
        expect(fetchCalls.some((u) => u.endsWith("/auth/sessions"))).toBe(true);

        // Sensitive recoveryCodes must never appear in broadcast onSyncStatus!
        const claimToken = "sdk-client-claim-token-0123456789ab";
        const regenStart = await srcClient.dispatch({
          input: {
            claimToken,
            code: "123456",
            method: "totp",
            operation: "twoFactorRegenerateRecoveryCodes",
          },
          method: "remoteAuthWorkflow",
        });
        const regenWfId = findSendHttpRequestId(regenStart);
        if (typeof regenWfId !== "number") {
          throw new Error("Expected numeric workflow id for recovery codes");
        }
        const regenDone = await waitFor(() =>
          statuses.find((s) => s.lastWorkflowResult?.requestId === regenWfId),
        );
        expect(regenDone.lastWorkflowResult).toMatchObject({
          data: {},
          ok: true,
          sensitiveResultAvailable: true,
        });
        expect(
          statuses.some((s) => JSON.stringify(s).includes("REC-ALPHA")),
        ).toBe(false);
        const wrongClaim = await srcClient.dispatch({
          claimToken: "wrong-sdk-claim-token-0000000000000",
          method: "takeRemoteWorkflowResult",
          workflowId: regenWfId,
        });
        expect(wrongClaim).toEqual({
          kind: "remoteWorkflowResult",
          result: { found: false, workflowId: regenWfId },
        });
        const claimed = await srcClient.dispatch({
          claimToken,
          method: "takeRemoteWorkflowResult",
          workflowId: regenWfId,
        });
        expect(claimed).toEqual({
          kind: "remoteWorkflowResult",
          result: {
            data: { recoveryCodes: ["REC-ALPHA", "REC-BETA"] },
            found: true,
            kind: "remoteAuthWorkflow",
            operation: "twoFactorRegenerateRecoveryCodes",
            workflowId: regenWfId,
          },
        });

        expectRootAccessDenied(
          await srcClient.dispatch({
            input: { isRoot: false, operation: "listJobs" },
            method: "remoteRootAdmin",
          }),
        );

        // Drive commercial remoteBillingWorkflow + remoteRootBillingAdmin over DirectEngineTransport.
        const billWfId = findSendHttpRequestId(
          await srcClient.dispatch({
            input: { action: "getManagementUrl", organizationId: "org-wf-1" },
            method: "remoteBillingWorkflow",
          }),
        );
        const billDone = await waitFor(() =>
          statuses.find((s) => s.lastWorkflowResult?.requestId === billWfId),
        );
        expect(billDone.lastWorkflowResult).toMatchObject({
          data: { managementUrl: "https://stripe.test/portal" },
          ok: true,
        });
        expect(
          fetchCalls.some((u) =>
            u.endsWith("/organizations/org-wf-1/billing/management-url"),
          ),
        ).toBe(true);

        expectRootAccessDenied(
          await srcClient.dispatch({
            input: { isRoot: false, operation: "listRevenuecatEventsReport" },
            method: "remoteRootBillingAdmin",
          }),
        );
        const rootBillWfId = findSendHttpRequestId(
          await srcClient.dispatch({
            input: {
              disposition: "unmatched",
              isRoot: true,
              operation: "listRevenuecatEventsReport",
            },
            method: "remoteRootBillingAdmin",
          }),
        );
        const rootBillDone = await waitFor(() =>
          statuses.find(
            (s) => s.lastWorkflowResult?.requestId === rootBillWfId,
          ),
        );
        expect(rootBillDone.lastWorkflowResult?.ok).toBe(true);
        expect(
          fetchCalls.some((u) =>
            u.includes("/root/reports/revenuecat-events?disposition=unmatched"),
          ),
        ).toBe(true);
      } finally {
        await srcClient.close();
        await dstClient.close();
      }
    });

    test("dispatches workflow commands over RemoteEngineTransport (AsyncEngineHost)", async () => {
      const native = openNativeMemoryEngine();
      const client = createEngineClient(
        createRemoteEngineTransport(
          {
            callRawProto: (req) => Promise.resolve(native.callRawProto(req)),
            close: () => native.close(),
          },
          { closeChannelOnClose: true, runtimePeerSeed: "remote-wf-seed" },
        ),
      );
      try {
        await client.dispatch({ method: "migrateSchema" });
        await client.dispatch({
          method: "upsertContainer",
          params: {
            displayName: "Remote Docs",
            id: "ctr-r1",
            organizationId: "org-r1",
          },
        });
        await client.dispatch({
          method: "saveDocument",
          params: {
            containerId: "ctr-r1",
            documentId: "srv-r1",
            localId: "doc-r1",
            text: "remote blame body",
          },
        });
        const attr = await client.dispatch({
          method: "listDocumentAttribution",
          params: { localId: "doc-r1" },
        });
        expect(attr.kind).toBe("documentAttribution");
        if (attr.kind === "documentAttribution") {
          expect(attr.result.localId).toBe("doc-r1");
        }

        const blame = await client.dispatch({
          method: "inspectDocumentBlame",
          params: { localId: "doc-r1" },
        });
        expect(blame.kind).toBe("documentBlame");

        const usage = await client.dispatch({
          method: "measureOrgDeviceDataUsage",
          organizationId: "org-r1",
        });
        expect(usage.kind).toBe("orgDeviceDataUsage");
        if (usage.kind === "orgDeviceDataUsage") {
          expect(usage.usage.documents.documentCount).toBeGreaterThanOrEqual(1);
        }

        const pubBytes = new Uint8Array(32).fill(0x66);
        const fp = createHash("sha256").update(pubBytes).digest("hex");
        const journal = await client.dispatch({
          method: "getPolicyJournalStatus",
          scope: {
            identityTrustDomain: "api.example",
            organizationId: "org-r1",
            signingFingerprint: fp,
            userId: "u-1",
          },
          signingPublicKeyBase64: Buffer.from(pubBytes).toString("base64"),
        });
        expect(journal).toEqual({
          kind: "policyJournalStatus",
          status: { status: "empty" },
        });

        // Drive commercial remoteBillingWorkflow + remoteRootBillingAdmin over RemoteEngineTransport.
        const nowMs = Date.now();
        await client.dispatch({
          config: {
            apiOrigin: "https://api.example.test",
            deviceId: "dev-r1",
            userId: "u-1",
          },
          initialCrawl: false,
          method: "syncStart",
          session: {
            issuedAtMs: nowMs,
            loginWsTicket: { issuedAtMs: nowMs, ticket: "ws-r1" },
            token: "tok-r1",
            userId: "u-1",
          },
        });
        expectRootAccessDenied(
          await client.dispatch({
            input: { isRoot: false, operation: "listRevenuecatEventsReport" },
            method: "remoteRootBillingAdmin",
          }),
        );
        const remoteBillStart = await client.dispatch({
          input: { action: "getManagementUrl", organizationId: "org-r1" },
          method: "remoteBillingWorkflow",
        });
        expect(remoteBillStart.kind).toBe("syncStatus");
        if (remoteBillStart.kind === "syncStatus") {
          const http = remoteBillStart.status.effects.find(
            (e) => e.type === "sendHttp",
          );
          expect(http?.type).toBe("sendHttp");
          if (http?.type === "sendHttp") {
            expect(http.url).toBe(
              "https://api.example.test/organizations/org-r1/billing/management-url",
            );
          }
        }
      } finally {
        await client.close();
      }
    });
  },
);
