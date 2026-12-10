import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import { createCapacitorNativeBlobStore } from "./capacitorNativeBlobStore";
import { createCapacitorNativeSQLiteRuntime } from "./capacitorNativeSqliteRuntime";
import {
  type ActiveCapacitorNativeSqliteSlot,
  transitionCapacitorNativeSqliteRuntimeState,
} from "./capacitorNativeSqliteRuntimeState";
import {
  resolveCapacitorNativeEngineCapabilities,
  type TearleadsEnginePlugin,
} from "./tearleadsEnginePlugin";

function createFakeEnginePlugin() {
  const blobs = new Map<string, Uint8Array>();
  const uploads = new Map<string, { chunks: Uint8Array[]; key: string }>();
  const abortedUploads: string[] = [];
  const sqliteCalls: Array<{
    readonly connectionId: string;
    readonly method: string;
    readonly paramsJson?: string;
  }> = [];
  let nextUploadId = 1;
  let sqliteResponse: (
    method: string,
    paramsJson: string | undefined,
  ) => string = (method) =>
    method === "ping"
      ? JSON.stringify({ message: "pong", ok: true })
      : JSON.stringify({ ok: true });

  const keyFor = (namespace: string, storageKey: string) =>
    `${namespace}::${storageKey}`;

  const plugin: TearleadsEnginePlugin = {
    async blobDelete({ namespace, storageKey }) {
      blobs.delete(keyFor(namespace, storageKey));
    },
    async blobRead({ byteLength, namespace, offset, storageKey }) {
      const data = blobs.get(keyFor(namespace, storageKey));
      if (!data) {
        return { exists: false, totalByteLength: 0 };
      }
      const start = offset ?? 0;
      const len = byteLength ?? data.byteLength - start;
      const slice = data.subarray(start, start + len);
      return {
        base64: bytesToBase64(slice),
        exists: true,
        totalByteLength: data.byteLength,
      };
    },
    async blobStat({ namespace, storageKey }) {
      const data = blobs.get(keyFor(namespace, storageKey));
      if (!data) {
        return { byteLength: 0, exists: false };
      }
      return { byteLength: data.byteLength, exists: true };
    },
    async blobWrite({ base64, namespace, storageKey }) {
      blobs.set(
        keyFor(namespace, storageKey),
        new Uint8Array(base64ToBytes(base64)),
      );
    },
    async blobWriteAbort({ uploadId }) {
      abortedUploads.push(uploadId);
      uploads.delete(uploadId);
    },
    async blobWriteBegin({ namespace, storageKey }) {
      const uploadId = `upload-${nextUploadId}`;
      nextUploadId += 1;
      uploads.set(uploadId, { chunks: [], key: keyFor(namespace, storageKey) });
      return { uploadId };
    },
    async blobWriteChunk({ base64, uploadId }) {
      const upload = uploads.get(uploadId);
      if (!upload) {
        throw new Error("Unknown upload");
      }
      upload.chunks.push(new Uint8Array(base64ToBytes(base64)));
    },
    async blobWriteCommit({ uploadId }) {
      const upload = uploads.get(uploadId);
      if (!upload) {
        throw new Error("Unknown upload");
      }
      uploads.delete(uploadId);
      const total = upload.chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const combined = new Uint8Array(total);
      let cursor = 0;
      for (const chunk of upload.chunks) {
        combined.set(chunk, cursor);
        cursor += chunk.byteLength;
      }
      blobs.set(upload.key, combined);
    },
    async getCapabilities() {
      return { nativeBlobs: true, nativeSqlite: true };
    },
    async sqliteRpc({ connectionId, method, paramsJson }) {
      sqliteCalls.push({
        connectionId,
        method,
        ...(paramsJson !== undefined ? { paramsJson } : {}),
      });
      return { responseJson: sqliteResponse(method, paramsJson) };
    },
    async storageWipe() {
      blobs.clear();
    },
  };

  return {
    abortedUploads,
    blobs,
    plugin,
    setSqliteResponse(
      fn: (method: string, paramsJson: string | undefined) => string,
    ) {
      sqliteResponse = fn;
    },
    sqliteCalls,
  };
}

test("resolveCapacitorNativeEngineCapabilities validates capability flags", async () => {
  const { plugin } = createFakeEnginePlugin();
  expect(await resolveCapacitorNativeEngineCapabilities(plugin)).toEqual({
    nativeBlobs: true,
    nativeSqlite: true,
  });

  const malformedPlugin: TearleadsEnginePlugin = {
    ...plugin,
    getCapabilities: async () =>
      JSON.parse('{"nativeBlobs":"yes","nativeSqlite":false}'),
  };
  await expect(
    resolveCapacitorNativeEngineCapabilities(malformedPlugin),
  ).rejects.toThrow("malformed flags");
});

test("createCapacitorNativeBlobStore supports single-shot, streaming, chunked reads, abort, and delete", async () => {
  const { abortedUploads, plugin } = createFakeEnginePlugin();
  const store = createCapacitorNativeBlobStore(plugin, "vault-ns");

  expect(await store.readBytes("missing")).toBeNull();
  expect(await store.openByteSource("missing")).toBeNull();

  const small = new TextEncoder().encode("small encrypted blob");
  await store.writeBytes("small", small);
  expect(await store.readBytes("small")).toEqual(small);

  // Exceeds the 2 MiB single-shot limit so writeBytes streams in 1 MiB chunks.
  const large = new Uint8Array(2 * 1024 * 1024 + 512);
  for (let i = 0; i < large.byteLength; i += 4096) {
    large[i] = i % 251;
  }
  await store.writeBytes("large", large);

  const source = await store.openByteSource("large");
  expect(source?.byteLength).toBe(large.byteLength);
  // Read across multiple 1 MiB chunk boundaries in a single call.
  const slice = await source?.read(100, 1_500_000);
  expect(slice).toEqual(large.slice(100, 1_500_100));

  // Aborts streaming upload when assertCurrent fails mid-transfer.
  let checks = 0;
  await expect(
    store.writeByteSource(
      "aborted",
      {
        byteLength: large.byteLength,
        async read(offset, byteLength) {
          return large.slice(offset, offset + byteLength);
        },
      },
      () => {
        checks += 1;
        if (checks === 2) {
          throw new Error("stale-store-lease");
        }
      },
    ),
  ).rejects.toThrow("stale-store-lease");
  expect(abortedUploads).toHaveLength(1);
  expect(await store.readBytes("aborted")).toBeNull();

  await store.deleteBytes("small");
  expect(await store.readBytes("small")).toBeNull();

  // Detects concurrent size change between stat and read.
  await store.writeBytes("changing", new TextEncoder().encode("123456"));
  const changingSource = await store.openByteSource("changing");
  await store.writeBytes("changing", new TextEncoder().encode("1234567890"));
  await expect(changingSource?.read(0, 6)).rejects.toThrow(
    "changed concurrently",
  );
});

test("createCapacitorNativeSQLiteRuntime executes object/array rows and handles lifecycle transitions", async () => {
  const { plugin, setSqliteResponse, sqliteCalls } = createFakeEnginePlugin();
  setSqliteResponse((method, paramsJson) => {
    if (method === "ping") {
      return JSON.stringify({ message: "pong", ok: true });
    }
    if (method === "exec") {
      const parsed: unknown = paramsJson ? JSON.parse(paramsJson) : {};
      const rowMode =
        typeof parsed === "object" && parsed !== null
          ? Reflect.get(parsed, "rowMode")
          : "object";
      return JSON.stringify({
        ok: true,
        rows:
          rowMode === "array"
            ? [[1, "alice", null]]
            : [{ id: 1, name: "alice", tag: null }],
      });
    }
    return JSON.stringify({ ok: true });
  });

  const runtime = createCapacitorNativeSQLiteRuntime(plugin);
  const firstId = runtime.id;
  expect(await runtime.client.ping()).toEqual({ message: "pong", ok: true });
  await runtime.client.init({
    cipher: "chacha20",
    dbName: "test-db",
    key: "",
    persistence: "memory",
  });

  const objectResult = await runtime.client.exec({
    rowMode: "object",
    sql: "SELECT 1 AS id, 'alice' AS name, NULL AS tag",
  });
  expect(objectResult).toEqual({
    ok: true,
    rows: [{ id: 1, name: "alice", tag: null }],
  });

  const arrayResult = await runtime.client.exec({
    rowMode: "array",
    sql: "SELECT 1, 'alice', NULL",
  });
  expect(arrayResult).toEqual({
    ok: true,
    rows: [[1, "alice", null]],
  });

  // Conditional delete aborts deletion and closes if current() turns false.
  await runtime.client.delete(() => false);
  const lastTwo = sqliteCalls.slice(-2).map((entry) => entry.method);
  expect(lastTwo).toEqual(["prepareDelete", "close"]);

  // renewClient retires the previous client and allocates a new connection ID.
  const prevClient = runtime.client;
  runtime.renewClient?.();
  expect(runtime.id).not.toBe(firstId);
  await expect(prevClient.ping()).rejects.toThrow("destroyed");

  // deleteData deletes and closes the active runtime.
  await runtime.deleteData();
  expect(sqliteCalls.at(-1)?.method).toBe("delete");
  await expect(runtime.client.ping()).rejects.toThrow("destroyed");

  // Closed runtime ignores subsequent lifecycle transitions.
  runtime.renewClient?.();
  runtime.destroy();
  runtime.terminateNow?.();
});

test("createCapacitorNativeSQLiteRuntime rejects an in-flight exec when retired mid-flight", async () => {
  const { plugin } = createFakeEnginePlugin();
  let resolveRpc: ((value: { responseJson: string }) => void) | undefined;
  const slowPlugin: TearleadsEnginePlugin = {
    ...plugin,
    sqliteRpc({ method }) {
      if (method === "exec") {
        return new Promise((resolve) => {
          resolveRpc = resolve;
        });
      }
      return Promise.resolve({ responseJson: JSON.stringify({ ok: true }) });
    },
  };

  const runtime = createCapacitorNativeSQLiteRuntime(slowPlugin);
  const inFlight = runtime.client.exec({ sql: "SELECT 1" });
  runtime.renewClient?.();
  resolveRpc?.({
    responseJson: JSON.stringify({ ok: true, rows: [{ x: 1 }] }),
  });

  await expect(inFlight).rejects.toThrow("destroyed");
});

test("transitionCapacitorNativeSqliteRuntimeState is pure and idempotent once closed", () => {
  const makeSlot = (id: string): ActiveCapacitorNativeSqliteSlot => ({
    client: createCapacitorNativeSQLiteRuntime(createFakeEnginePlugin().plugin)
      .client,
    closeBestEffort: async () => undefined,
    id,
  });
  const slotA = makeSlot("slot-a");
  const slotB = makeSlot("slot-b");

  const renewed = transitionCapacitorNativeSqliteRuntimeState(
    { active: slotA, status: "active" },
    { next: slotB, type: "renew" },
  );
  expect(renewed.nextState.status).toBe("active");
  expect(renewed.effect).toEqual({ slot: slotA, type: "retire" });

  const deleted = transitionCapacitorNativeSqliteRuntimeState(
    renewed.nextState,
    {
      type: "delete",
    },
  );
  expect(deleted.nextState.status).toBe("closed");
  expect(deleted.effect).toEqual({ slot: slotB, type: "deleteAndRetire" });

  const afterClosed = transitionCapacitorNativeSqliteRuntimeState(
    deleted.nextState,
    { type: "close" },
  );
  expect(afterClosed.nextState).toBe(deleted.nextState);
  expect(afterClosed.effect).toEqual({ type: "none" });
});
