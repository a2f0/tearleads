import { describe, expect, test } from "bun:test";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import {
  createEngineClient,
  createRemoteEngineTransport,
  deriveRemoteEngineBlobKey,
} from "./index";

const hasNative = isNativeLibraryAvailable();

async function waitFor<T>(
  check: () => T | undefined,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for remote EngineClient condition.");
}

describe("createRemoteEngineTransport (mock channel, dylib-free)", () => {
  test("drops sync effects from an in-flight async callback when close() runs mid-await", async () => {
    let fetchCount = 0;
    let timerCount = 0;
    const enteredDeliver = Promise.withResolvers<void>();
    const releaseDeliver = Promise.withResolvers<void>();

    const makeStatus = (effects: ReadonlyArray<Record<string, unknown>>) => ({
      authenticated: true,
      credentialsInstalled: false,
      effects,
      lastWorkflowResult: null,
      lifecycle: "active",
      pendingAttachmentSyncs: [],
      pendingDocumentSyncs: [],
      pendingHttpRequestId: null,
      primaryAttention: null,
      realtimeState: "disconnected",
      treeReady: false,
    });

    const transport = createRemoteEngineTransport(
      {
        async callRawJson(requestJson) {
          const parsed: unknown = JSON.parse(requestJson);
          const method =
            typeof parsed === "object" && parsed !== null
              ? Reflect.get(parsed, "method")
              : null;
          if (method === "listSliceRevisions") {
            return JSON.stringify({ ok: true, result: { revisions: [] } });
          }
          if (method === "syncStep") {
            return JSON.stringify({
              ok: true,
              result: makeStatus([
                {
                  bodyBase64: null,
                  headers: [],
                  method: "GET",
                  requestId: 1,
                  type: "sendHttp",
                  url: "https://api.example.test/step-1",
                },
              ]),
            });
          }
          if (method === "syncDeliverHttpResponse") {
            enteredDeliver.resolve();
            await releaseDeliver.promise;
            return JSON.stringify({
              ok: true,
              result: makeStatus([
                {
                  bodyBase64: null,
                  headers: [],
                  method: "GET",
                  requestId: 2,
                  type: "sendHttp",
                  url: "https://api.example.test/post-close-leak",
                },
                {
                  delayMs: 50,
                  timerId: 99,
                  type: "scheduleTimer",
                },
              ]),
            });
          }
          return JSON.stringify({ ok: true, result: makeStatus([]) });
        },
      },
      {
        syncNetwork: {
          createWebSocket: () => ({
            addEventListener: () => undefined,
            close: () => undefined,
            readyState: 0,
            send: () => undefined,
          }),
          fetchImpl: async () => {
            fetchCount += 1;
            return new Response("{}", { status: 200 });
          },
          setTimeoutImpl: (cb, ms) => {
            if (ms === 50) {
              timerCount += 1;
            }
            return setTimeout(cb, ms);
          },
        },
      },
    );

    const client = createEngineClient(transport);
    await client.dispatch({
      config: {
        apiOrigin: "https://api.example.test",
        deviceId: "dev-race",
        userId: "user-race",
      },
      initialCrawl: true,
      method: "syncStart",
      session: {
        issuedAtMs: Date.now(),
        token: "tok-race",
        userId: "user-race",
      },
    });

    await enteredDeliver.promise;
    const closing = client.close();
    releaseDeliver.resolve();
    await closing;

    expect(fetchCount).toBe(1);
    expect(timerCount).toBe(0);
  });

  test("routes core, extra, and error envelopes without requiring the native library", async () => {
    const seenMethods: string[] = [];
    const transport = createRemoteEngineTransport({
      async callRawJson(requestJson) {
        const parsed: unknown = JSON.parse(requestJson);
        const method =
          typeof parsed === "object" && parsed !== null
            ? String(Reflect.get(parsed, "method"))
            : "";
        seenMethods.push(method);
        if (method === "version") {
          return JSON.stringify({
            ok: true,
            result: {
              registeredKinds: ["note"],
              schemaVersion: 1,
              tableCount: 74,
              version: "0.1.0",
            },
          });
        }
        if (method === "listSliceRevisions") {
          return JSON.stringify({ ok: true, result: { revisions: [] } });
        }
        if (method === "listLocalSyncNotices") {
          return JSON.stringify({ ok: true, result: { notices: [] } });
        }
        if (method === "listOrgSyncPauses") {
          return JSON.stringify({
            ok: true,
            result: { pausedOrganizationIds: [], resumeResets: {} },
          });
        }
        if (method === "getContainer") {
          return JSON.stringify({
            code: "not_found",
            message: "container missing",
            ok: false,
          });
        }
        return JSON.stringify({ ok: true, result: {} });
      },
    });
    const client = createEngineClient(transport);
    try {
      expect(await client.dispatch({ method: "version" })).toEqual({
        kind: "version",
        version: {
          registeredKinds: ["note"],
          schemaVersion: 1,
          tableCount: 74,
          version: "0.1.0",
        },
      });
      expect(await client.dispatch({ method: "listLocalSyncNotices" })).toEqual(
        { kind: "localSyncNotices", notices: [] },
      );
      expect(await client.dispatch({ method: "listOrgSyncPauses" })).toEqual({
        kind: "orgSyncPauses",
        pauses: { pausedOrganizationIds: [], resumeResets: {} },
      });
      await expect(
        client.dispatch({ containerId: "missing", method: "getContainer" }),
      ).rejects.toThrow("container missing");
      expect(seenMethods).toContain("listLocalSyncNotices");
      expect(seenMethods).toContain("listOrgSyncPauses");
    } finally {
      await client.close();
    }
  });

  test("close() bounds drain wait via closeTimeoutMs when a bridge RPC stalls", async () => {
    let channelClosed = false;
    const transport = createRemoteEngineTransport(
      {
        callRawJson: () => new Promise<string>(() => undefined),
        close() {
          channelClosed = true;
        },
      },
      { closeChannelOnClose: true, closeTimeoutMs: 25 },
    );
    const client = createEngineClient(transport);
    void client.dispatch({ method: "version" }).catch(() => undefined);
    await client.close();
    expect(channelClosed).toBe(true);
  });
});

describe("deriveRemoteEngineBlobKey", () => {
  test("derives deterministic 32-byte scope-separated HKDF keys", async () => {
    const keyA1 = await deriveRemoteEngineBlobKey("vault-secret", "scope-a");
    const keyA2 = await deriveRemoteEngineBlobKey("vault-secret", "scope-a");
    const keyB = await deriveRemoteEngineBlobKey("vault-secret", "scope-b");
    expect(keyA1.byteLength).toBe(32);
    expect(keyA1).toEqual(keyA2);
    expect(keyA1).not.toEqual(keyB);
  });
});

describe.if(hasNative)(
  "createRemoteEngineTransport over native callRawJson",
  () => {
    test("drives EngineClient snapshots, mutations, and reactive slice invalidations", async () => {
      const native = openNativeMemoryEngine();
      let channelClosed = false;
      const transport = createRemoteEngineTransport(
        {
          async callRawJson(requestJson) {
            await Promise.resolve();
            return native.callRawJson(requestJson);
          },
          close() {
            channelClosed = true;
            native.close();
          },
        },
        { closeChannelOnClose: true, runtimePeerSeed: "remote-peer-seed" },
      );
      const client = createEngineClient(transport);

      try {
        await client.dispatch({ method: "migrateSchema" });
        await client.dispatch({
          method: "upsertContainer",
          params: {
            displayName: "Remote Folder",
            id: "c-remote",
            organizationId: "org-remote",
          },
        });

        const notifications: number[] = [];
        const unsub = client.subscribe(
          "explorer",
          () => {
            notifications.push(notifications.length + 1);
          },
          { containerId: "c-remote" },
        );

        const initial = await waitFor(() => {
          const view = client.getSnapshot("explorer", {
            containerId: "c-remote",
          });
          return view.status === "ready" ? view : undefined;
        });
        expect(initial.state.containers.some((c) => c.id === "c-remote")).toBe(
          true,
        );
        expect(initial.state.documents).toHaveLength(0);

        await client.dispatch({
          method: "saveDocument",
          params: {
            containerId: "c-remote",
            documentKind: "note",
            localId: "doc-remote-1",
            text: "# Hello Remote Engine\nBody text",
          },
        });

        const updated = await waitFor(() => {
          const view = client.getSnapshot("explorer", {
            containerId: "c-remote",
          });
          return view.status === "ready" && view.state.documents.length === 1
            ? view
            : undefined;
        });
        expect(updated.state.documents[0]?.localId).toBe("doc-remote-1");
        expect(updated.revision).toBeGreaterThan(initial.revision);

        // Encrypted blobs roundtrip over remote JSON channel.
        const payload = new TextEncoder().encode("remote-encrypted-blob");
        await client.dispatch({
          bytes: payload,
          method: "writeBlob",
          storageKey: "remote/blob-1",
        });
        const readRes = await client.dispatch({
          method: "readBlob",
          storageKey: "remote/blob-1",
        });
        expect(readRes).toEqual({ bytes: payload, kind: "blobRead" });

        unsub();
      } finally {
        await client.close();
      }
      expect(channelClosed).toBe(true);
      await expect(client.dispatch({ method: "version" })).rejects.toThrow(
        "closed",
      );
    });

    test("runs async sync effects and cleans up cleanly on close", async () => {
      const native = openNativeMemoryEngine();
      let fetchCount = 0;
      const transport = createRemoteEngineTransport(
        {
          async callRawJson(requestJson) {
            return native.callRawJson(requestJson);
          },
          close() {
            native.close();
          },
        },
        {
          closeChannelOnClose: true,
          syncNetwork: {
            createWebSocket: () => ({
              addEventListener: () => undefined,
              close: () => undefined,
              readyState: 0,
              send: () => undefined,
            }),
            fetchImpl: async () => {
              fetchCount += 1;
              return new Response(
                JSON.stringify({
                  containers: [],
                  nextWatermark: null,
                  tombstones: [],
                }),
                {
                  headers: { "content-type": "application/json" },
                  status: 200,
                },
              );
            },
          },
        },
      );
      const client = createEngineClient(transport);
      const syncStatuses: string[] = [];
      const unsub = client.onSyncStatus((status) => {
        syncStatuses.push(status.lifecycle);
      });

      try {
        await client.dispatch({ method: "migrateSchema" });
        const startRes = await client.dispatch({
          config: {
            apiOrigin: "https://api.example.test",
            deviceId: "dev-remote",
            userId: "user-remote",
          },
          initialCrawl: true,
          method: "syncStart",
          session: {
            issuedAtMs: Date.now(),
            token: "tok-remote",
            userId: "user-remote",
          },
        });
        expect(startRes.kind).toBe("syncStatus");
        await waitFor(() => (fetchCount > 0 ? fetchCount : undefined));
        expect(syncStatuses).toContain("active");
      } finally {
        unsub();
        await client.close();
      }
    });

    test("routes migrated EngineClient RPCs over optional callRawProto with zero JSON calls", async () => {
      const native = openNativeMemoryEngine();
      const jsonMethods: string[] = [];
      let protoCalls = 0;
      const transport = createRemoteEngineTransport(
        {
          async callRawJson(requestJson) {
            const parsed = JSON.parse(requestJson) as { method?: string };
            jsonMethods.push(parsed.method ?? "unknown");
            return native.callRawJson(requestJson);
          },
          async callRawProto(requestBytes) {
            protoCalls += 1;
            return native.callRawProto(requestBytes);
          },
          close() {
            native.close();
          },
        },
        { closeChannelOnClose: true, runtimePeerSeed: "remote-proto-seed" },
      );
      const client = createEngineClient(transport);

      try {
        await client.dispatch({ method: "migrateSchema" });
        const payload = new TextEncoder().encode("remote-proto-binary-blob");
        await client.dispatch({
          bytes: payload,
          method: "writeBlob",
          storageKey: "remote/proto-1",
        });
        expect(
          await client.dispatch({
            method: "readBlob",
            storageKey: "remote/proto-1",
          }),
        ).toEqual({ bytes: payload, kind: "blobRead" });
        const exported = await client.dispatch({
          method: "exportBackup",
          options: { password: "remote-proto-password" },
        });
        expect(exported.kind).toBe("backupExported");
        expect(jsonMethods).toEqual([]);
        expect(protoCalls).toBeGreaterThanOrEqual(4);

        await client.dispatch({
          method: "upsertContainer",
          params: {
            displayName: "Proto Hybrid",
            id: "c-proto-hybrid",
            organizationId: "org-proto",
          },
        });
        expect(jsonMethods).toEqual([]);
        expect(protoCalls).toBeGreaterThanOrEqual(5);

        await client.dispatch({ method: "listContacts" });
        expect(jsonMethods).toEqual([]);
        expect(protoCalls).toBeGreaterThanOrEqual(6);

        await client.dispatch({
          claimToken: "claim-token-00000001",
          method: "takeRemoteWorkflowResult",
          workflowId: 1,
        });
        expect(jsonMethods).toEqual([]);
        expect(protoCalls).toBeGreaterThanOrEqual(7);
      } finally {
        await client.close();
      }
    });
  },
);
