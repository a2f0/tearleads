import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import { isCoLocatedRustEngineRequest } from "../sqlite/engine-worker/coLocatedRustEngineProtocol";
import type { CoLocatedSyncNetworkOptions } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
  type EngineWasmSyncStatus,
} from "./index";

const hasNative = isNativeLibraryAvailable();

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

  test("validates worker protocol payloads for all 20 new workflow commands", () => {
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
            signerDeviceId: "d-1",
            signerPublicKeyBase64: "AAAA",
            signerSecretKeyBase64: "BBBB",
            signerUserId: "u-1",
          },
          operation: "create",
          parentProjection: {},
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
    ];
    for (const sample of validSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }

    const invalidSamples: unknown[] = [
      // Silent unencrypted beginBackupExport refused.
      { id: 1, method: "beginBackupExport", options: { includeBlobs: false } },
      { id: 2, method: "readBackupExportChunk", sessionId: "" },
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
        await srcClient.dispatch({
          input: { operation: "listSessions" },
          method: "remoteAuthWorkflow",
        });
        const sessionsDone = await waitFor(() =>
          statuses.find(
            (s) =>
              s.lastWorkflowResult?.kind === "remoteAuthWorkflow" &&
              s.lastWorkflowResult.operation === "listSessions",
          ),
        );
        expect(sessionsDone.lastWorkflowResult?.ok).toBe(true);
        expect(fetchCalls.some((u) => u.endsWith("/auth/sessions"))).toBe(true);

        const rootDenied = await srcClient.dispatch({
          input: { isRoot: false, operation: "listJobs" },
          method: "remoteRootAdmin",
        });
        expect(rootDenied.kind).toBe("syncStatus");
        if (rootDenied.kind === "syncStatus") {
          expect(rootDenied.status.lastWorkflowResult).toMatchObject({
            errorCode: "root_access_required",
            ok: false,
            status: 403,
          });
        }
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
            callRawJson: (req) => Promise.resolve(native.callRawJson(req)),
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
      } finally {
        await client.close();
      }
    });
  },
);
