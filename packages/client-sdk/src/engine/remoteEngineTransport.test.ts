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
  },
);
