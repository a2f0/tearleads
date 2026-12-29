import { describe, expect, test } from "bun:test";
import {
  type BlobBytes,
  type BlobThumbnailRenderer,
  createEngineClient,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineTransport,
  Thumbnails,
} from "@tearleads/client-sdk";
import type { EngineBlobThumbnailRecord } from "@tearleads/core/engine-wasm";
import { bindEngineThumbnails } from "./engineThumbnailBackfill";
import { getOrCreateEngineThumbnails } from "./engineThumbnails";

function createTestClient(
  handler: (
    command: EngineClientCommand,
  ) => EngineClientCommandResult | Promise<EngineClientCommandResult>,
): {
  readonly client: EngineClient;
  readonly commands: EngineClientCommand[];
} {
  const commands: EngineClientCommand[] = [];
  const transport: EngineTransport = {
    execute: async (command) => {
      commands.push(command);
      if (command.method === "getSliceSnapshot") {
        return {
          kind: "sliceSnapshot",
          snapshot: { revision: 0, slice: command.slice, state: {} } as Extract<
            EngineClientCommandResult,
            { readonly kind: "sliceSnapshot" }
          >["snapshot"],
        };
      }
      return await handler(command);
    },
    subscribePushEvents: () => () => undefined,
  };
  return { client: createEngineClient(transport), commands };
}

function flushTimers(ms = 30): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readyRecord(storageKey: string): EngineBlobThumbnailRecord {
  return {
    attemptCount: 0,
    mimeType: "image/webp",
    nextRetryAtMs: null,
    rendererVersion: 1,
    status: "ready",
    storageKey,
  };
}

function makeRenderer(
  bytes: readonly number[] = [11, 22],
): BlobThumbnailRenderer {
  return {
    render: async () => ({
      images: [
        new Uint8Array(bytes) as BlobBytes,
        new Uint8Array([33, 44]) as BlobBytes,
      ],
      mimeType: "image/webp",
    }),
  };
}

function createStatefulMockEngine(input: {
  readonly blobs: Map<string, Uint8Array>;
  readonly metadata: Map<string, EngineBlobThumbnailRecord>;
  readonly mimeTypeByKey: ReadonlyMap<string, string>;
  readonly onDelete?: ((storageKey: string) => void) | undefined;
}) {
  return createTestClient((command) => {
    switch (command.method) {
      case "getBlobThumbnail":
        return {
          kind: "blobThumbnail",
          thumbnail: input.metadata.get(command.storageKey) ?? null,
        };
      case "readBlob":
        return {
          bytes: input.blobs.get(command.storageKey) ?? null,
          kind: "blobRead",
          storageKey: command.storageKey,
        };
      case "writeBlob":
        input.blobs.set(command.storageKey, new Uint8Array(command.bytes));
        return {
          byteLength: command.bytes.byteLength,
          kind: "blobWritten",
          storageKey: command.storageKey,
        };
      case "deleteBlobThumbnail": {
        input.onDelete?.(command.storageKey);
        const deleted = input.metadata.delete(command.storageKey);
        input.blobs.delete(`${command.storageKey}@small`);
        input.blobs.delete(`${command.storageKey}@large`);
        return {
          deleted,
          kind: "blobThumbnailDeleted",
          storageKey: command.storageKey,
        };
      }
      case "listBlobsNeedingThumbnails": {
        const candidates = Array.from(input.mimeTypeByKey.entries())
          .filter(([key]) => {
            const row = input.metadata.get(key);
            return !row || row.status === "retryable";
          })
          .map(([storageKey, mimeType]) => ({
            byteLength: input.blobs.get(storageKey)?.byteLength ?? 4,
            mimeType,
            storageKey,
          }))
          .sort((a, b) => (a.storageKey < b.storageKey ? -1 : 1));
        const after = command.after ?? "";
        const page = candidates.filter((c) => c.storageKey > after);
        return {
          kind: "blobsNeedingThumbnails",
          result: { candidates: page, totalCount: candidates.length },
        };
      }
      case "recordBlobThumbnail": {
        const record: EngineBlobThumbnailRecord = {
          attemptCount: 0,
          mimeType: command.mimeType,
          nextRetryAtMs: null,
          rendererVersion: command.rendererVersion ?? 0,
          status: command.status,
          storageKey: command.storageKey,
        };
        input.metadata.set(command.storageKey, record);
        return { kind: "blobThumbnail", thumbnail: record };
      }
      default:
        throw new Error(`Unexpected command: ${command.method}`);
    }
  });
}

describe("EngineBackedThumbnails stale cache self-healing", () => {
  test("evicts 8+ concurrent stale ready rows beyond the read concurrency cap and redraws all of them", async () => {
    const keys = Array.from({ length: 8 }, (_, index) => `stale-key-${index}`);
    const blobs = new Map<string, Uint8Array>(
      keys.map((key) => [key, new Uint8Array([0x25, 0x50, 0x44, 0x46])]),
    );
    const metadata = new Map<string, EngineBlobThumbnailRecord>(
      keys.map((key) => [key, readyRecord(key)]),
    );
    const mimeTypeByKey = new Map(keys.map((key) => [key, "application/pdf"]));
    const { client, commands } = createStatefulMockEngine({
      blobs,
      metadata,
      mimeTypeByKey,
    });

    const facade = new Thumbnails(makeRenderer([7, 8]), true);
    const cleanup = bindEngineThumbnails({
      debounceMs: 5,
      engineClient: client,
      thumbnailsFacade: facade,
    });

    try {
      const thumbnails = getOrCreateEngineThumbnails(client);
      const changed = new Set<string>();
      const unsub = thumbnails.subscribeChanges((key) => {
        if (key) changed.add(key);
      });

      await flushTimers(20);
      expect(
        commands.filter((cmd) => cmd.method === "recordBlobThumbnail"),
      ).toHaveLength(0);

      // Fire all 8 stale reads concurrently (exceeds MAX_CONCURRENT_THUMBNAIL_READS = 6).
      const initial = await Promise.all(
        keys.map((key) => thumbnails.read(key, "small")),
      );
      expect(initial).toEqual(keys.map(() => null));

      const deletedKeys = commands
        .filter((cmd) => cmd.method === "deleteBlobThumbnail")
        .map((cmd) => cmd.storageKey)
        .sort();
      expect(deletedKeys).toEqual([...keys].sort());

      await flushTimers(60);
      for (const key of keys) {
        expect(changed.has(key)).toBe(true);
        const redrawn = await thumbnails.read(key, "small");
        expect(redrawn?.mimeType).toBe("image/webp");
        expect(Array.from(redrawn?.bytes ?? [])).toEqual([7, 8]);
      }
      unsub();
    } finally {
      cleanup();
    }
  });

  test("evicts a stale key even when an unrelated key is recorded mid-read, but skips if the same key is recorded", async () => {
    const staleGate = Promise.withResolvers<void>();
    const racedGate = Promise.withResolvers<void>();
    const metadata = new Map<string, EngineBlobThumbnailRecord>([
      ["stale-key", readyRecord("stale-key")],
      ["raced-key", readyRecord("raced-key")],
      ["closed-key", readyRecord("closed-key")],
    ]);

    const { client, commands } = createTestClient(async (command) => {
      switch (command.method) {
        case "getBlobThumbnail":
          return {
            kind: "blobThumbnail",
            thumbnail: metadata.get(command.storageKey) ?? null,
          };
        case "readBlob":
          if (command.storageKey === "closed-key@small") {
            return { kind: "closed" };
          }
          if (command.storageKey === "stale-key@small") {
            await staleGate.promise;
          } else if (command.storageKey === "raced-key@small") {
            await racedGate.promise;
          }
          return {
            bytes: null,
            kind: "blobRead",
            storageKey: command.storageKey,
          };
        case "writeBlob":
          return {
            byteLength: command.bytes.byteLength,
            kind: "blobWritten",
            storageKey: command.storageKey,
          };
        case "recordBlobThumbnail":
          return {
            kind: "blobThumbnail",
            thumbnail: {
              attemptCount: 0,
              mimeType: command.mimeType,
              nextRetryAtMs: null,
              rendererVersion: command.rendererVersion ?? 0,
              status: command.status,
              storageKey: command.storageKey,
            },
          };
        case "deleteBlobThumbnail":
          return {
            deleted: metadata.delete(command.storageKey),
            kind: "blobThumbnailDeleted",
            storageKey: command.storageKey,
          };
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
    });

    const thumbnails = getOrCreateEngineThumbnails(client);
    const evicted: string[] = [];
    const unsub = thumbnails.subscribeStaleEvictions((key) =>
      evicted.push(key),
    );

    try {
      expect(await thumbnails.read("closed-key", "small")).toBeNull();
      expect(evicted).toEqual([]);

      const staleRead = thumbnails.read("stale-key", "small");
      const racedRead = thumbnails.read("raced-key", "small");
      await flushTimers(10);

      // Recording an unrelated key must NOT suppress stale-key's eviction,
      // while recording raced-key MUST suppress raced-key's eviction.
      await thumbnails.record({
        images: [{ bytes: new Uint8Array([1]), size: "small" }],
        mimeType: "image/webp",
        rendererVersion: 1,
        status: "ready",
        storageKey: "other-key",
      });
      await thumbnails.record({
        images: [{ bytes: new Uint8Array([2]), size: "small" }],
        mimeType: "image/webp",
        rendererVersion: 1,
        status: "ready",
        storageKey: "raced-key",
      });

      staleGate.resolve();
      racedGate.resolve();
      expect(await staleRead).toBeNull();
      expect(await racedRead).toBeNull();

      expect(evicted).toEqual(["stale-key"]);
      expect(
        commands
          .filter((cmd) => cmd.method === "deleteBlobThumbnail")
          .map((cmd) => cmd.storageKey),
      ).toEqual(["stale-key"]);
    } finally {
      unsub();
    }
  });

  test("schedules a redraw even if deleteBlobThumbnail rejects after marking the row retryable", async () => {
    const blobs = new Map<string, Uint8Array>([
      ["partial-key", new Uint8Array([1, 2, 3, 4])],
    ]);
    const metadata = new Map<string, EngineBlobThumbnailRecord>([
      ["partial-key", readyRecord("partial-key")],
    ]);
    const mimeTypeByKey = new Map([["partial-key", "image/png"]]);
    const { client } = createStatefulMockEngine({
      blobs,
      metadata,
      mimeTypeByKey,
      onDelete: (storageKey) => {
        // Mirror Rust `remove_one_thumbnail`: marks row retryable before failing file delete.
        metadata.set(storageKey, {
          attemptCount: 0,
          mimeType: null,
          nextRetryAtMs: null,
          rendererVersion: 1,
          status: "retryable",
          storageKey,
        });
        throw new Error("blob file unlink failed");
      },
    });

    const facade = new Thumbnails(makeRenderer([5, 6]), true);
    const cleanup = bindEngineThumbnails({
      debounceMs: 5,
      engineClient: client,
      thumbnailsFacade: facade,
    });

    try {
      const thumbnails = getOrCreateEngineThumbnails(client);
      expect(await thumbnails.read("partial-key", "small")).toBeNull();
      await flushTimers(40);
      const redrawn = await thumbnails.read("partial-key", "small");
      expect(redrawn?.mimeType).toBe("image/webp");
      expect(Array.from(redrawn?.bytes ?? [])).toEqual([5, 6]);
    } finally {
      cleanup();
    }
  });

  test("does not evict surviving sibling thumbnails when drawing is disabled", async () => {
    const blobs = new Map<string, Uint8Array>([
      ["disabled-key@small", new Uint8Array([9, 9])],
    ]);
    const metadata = new Map<string, EngineBlobThumbnailRecord>([
      ["disabled-key", readyRecord("disabled-key")],
    ]);
    const mimeTypeByKey = new Map([["disabled-key", "image/png"]]);
    const { client, commands } = createStatefulMockEngine({
      blobs,
      metadata,
      mimeTypeByKey,
    });

    const facade = new Thumbnails(makeRenderer(), false);
    const cleanup = bindEngineThumbnails({
      debounceMs: 5,
      engineClient: client,
      thumbnailsFacade: facade,
    });

    try {
      const thumbnails = getOrCreateEngineThumbnails(client);
      // `@large` is missing while drawing is off: do NOT delete the row or `@small`.
      expect(await thumbnails.read("disabled-key", "large")).toBeNull();
      expect(
        commands.filter((cmd) => cmd.method === "deleteBlobThumbnail"),
      ).toHaveLength(0);
      const small = await thumbnails.read("disabled-key", "small");
      expect(Array.from(small?.bytes ?? [])).toEqual([9, 9]);
    } finally {
      cleanup();
    }
  });

  test("does not loop when both derived thumbnail bytes and source bytes are absent", async () => {
    const blobs = new Map<string, Uint8Array>();
    const metadata = new Map<string, EngineBlobThumbnailRecord>([
      ["missing-source", readyRecord("missing-source")],
    ]);
    const mimeTypeByKey = new Map([["missing-source", "image/png"]]);
    const { client, commands } = createStatefulMockEngine({
      blobs,
      metadata,
      mimeTypeByKey,
    });

    const facade = new Thumbnails({ render: async () => null }, true);
    const cleanup = bindEngineThumbnails({
      debounceMs: 5,
      engineClient: client,
      thumbnailsFacade: facade,
    });

    try {
      const thumbnails = getOrCreateEngineThumbnails(client);
      expect(await thumbnails.read("missing-source", "small")).toBeNull();
      await flushTimers(30);
      expect(await thumbnails.read("missing-source", "small")).toBeNull();
      expect(
        commands.filter((cmd) => cmd.method === "deleteBlobThumbnail"),
      ).toHaveLength(1);
    } finally {
      cleanup();
    }
  });
});
