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

describe("EngineBackedThumbnails stale cache self-healing", () => {
  test("evicts a stale ready row when derived thumbnail bytes are missing and redraws via backfill", async () => {
    const blobs = new Map<string, Uint8Array>([
      ["pdf-key", new Uint8Array([0x25, 0x50, 0x44, 0x46])],
    ]);
    const metadata = new Map<string, EngineBlobThumbnailRecord>([
      [
        "pdf-key",
        {
          attemptCount: 0,
          mimeType: "image/webp",
          nextRetryAtMs: null,
          rendererVersion: 1,
          status: "ready",
          storageKey: "pdf-key",
        },
      ],
    ]);

    const { client, commands } = createTestClient((command) => {
      switch (command.method) {
        case "getBlobThumbnail":
          return {
            kind: "blobThumbnail",
            thumbnail: metadata.get(command.storageKey) ?? null,
          };
        case "readBlob":
          return {
            bytes: blobs.get(command.storageKey) ?? null,
            kind: "blobRead",
            storageKey: command.storageKey,
          };
        case "writeBlob":
          blobs.set(command.storageKey, new Uint8Array(command.bytes));
          return {
            byteLength: command.bytes.byteLength,
            kind: "blobWritten",
            storageKey: command.storageKey,
          };
        case "deleteBlobThumbnail": {
          const deleted = metadata.delete(command.storageKey);
          blobs.delete(`${command.storageKey}@small`);
          blobs.delete(`${command.storageKey}@large`);
          return {
            deleted,
            kind: "blobThumbnailDeleted",
            storageKey: command.storageKey,
          };
        }
        case "listBlobsNeedingThumbnails": {
          const candidates = metadata.has("pdf-key")
            ? []
            : [
                {
                  byteLength: 4,
                  mimeType: "application/pdf",
                  storageKey: "pdf-key",
                },
              ];
          return {
            kind: "blobsNeedingThumbnails",
            result: { candidates, totalCount: candidates.length },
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
          metadata.set(command.storageKey, record);
          return { kind: "blobThumbnail", thumbnail: record };
        }
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
    });

    const renderer: BlobThumbnailRenderer = {
      render: async () => ({
        images: [
          new Uint8Array([11, 22]) as BlobBytes,
          new Uint8Array([33, 44]) as BlobBytes,
        ],
        mimeType: "image/webp",
      }),
    };
    const facade = new Thumbnails(renderer, true);
    const cleanup = bindEngineThumbnails({
      debounceMs: 5,
      engineClient: client,
      thumbnailsFacade: facade,
    });

    try {
      const thumbnails = getOrCreateEngineThumbnails(client);
      const changed: Array<string | null> = [];
      const unsub = thumbnails.subscribeChanges((key) => changed.push(key));

      // Initial backfill finds nothing because metadata still claims `ready`.
      await flushTimers(25);
      expect(
        commands.filter((cmd) => cmd.method === "recordBlobThumbnail"),
      ).toHaveLength(0);

      // Reading detects the missing `@small` bytes, deletes the stale row, and
      // schedules a backfill pass that redraws both sizes.
      const first = await thumbnails.read("pdf-key", "small");
      expect(first).toBeNull();
      expect(
        commands.some(
          (cmd) =>
            cmd.method === "deleteBlobThumbnail" &&
            cmd.storageKey === "pdf-key",
        ),
      ).toBe(true);

      await flushTimers(40);
      expect(changed).toContain("pdf-key");
      const redrawn = await thumbnails.read("pdf-key", "small");
      expect(redrawn?.mimeType).toBe("image/webp");
      expect(Array.from(redrawn?.bytes ?? [])).toEqual([11, 22]);
      unsub();
    } finally {
      cleanup();
    }
  });

  test("does not loop when both derived thumbnail bytes and source bytes are absent", async () => {
    const metadata = new Map<string, EngineBlobThumbnailRecord>([
      [
        "missing-source",
        {
          attemptCount: 0,
          mimeType: "image/webp",
          nextRetryAtMs: null,
          rendererVersion: 1,
          status: "ready",
          storageKey: "missing-source",
        },
      ],
    ]);

    const { client, commands } = createTestClient((command) => {
      switch (command.method) {
        case "getBlobThumbnail":
          return {
            kind: "blobThumbnail",
            thumbnail: metadata.get(command.storageKey) ?? null,
          };
        case "readBlob":
          return {
            bytes: null,
            kind: "blobRead",
            storageKey: command.storageKey,
          };
        case "deleteBlobThumbnail":
          return {
            deleted: metadata.delete(command.storageKey),
            kind: "blobThumbnailDeleted",
            storageKey: command.storageKey,
          };
        case "listBlobsNeedingThumbnails": {
          const candidates = metadata.has("missing-source")
            ? []
            : [
                {
                  byteLength: 100,
                  mimeType: "image/png",
                  storageKey: "missing-source",
                },
              ];
          return {
            kind: "blobsNeedingThumbnails",
            result: { candidates, totalCount: candidates.length },
          };
        }
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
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

  test("does not evict metadata on closed engine responses or superseded in-flight reads", async () => {
    const readBlocked = Promise.withResolvers<void>();
    const metadata = new Map<string, EngineBlobThumbnailRecord>([
      [
        "closed-key",
        {
          attemptCount: 0,
          mimeType: "image/webp",
          nextRetryAtMs: null,
          rendererVersion: 1,
          status: "ready",
          storageKey: "closed-key",
        },
      ],
      [
        "raced-key",
        {
          attemptCount: 0,
          mimeType: "image/webp",
          nextRetryAtMs: null,
          rendererVersion: 1,
          status: "ready",
          storageKey: "raced-key",
        },
      ],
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
          await readBlocked.promise;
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
    expect(await thumbnails.read("closed-key", "small")).toBeNull();
    expect(
      commands.filter((cmd) => cmd.method === "deleteBlobThumbnail"),
    ).toHaveLength(0);

    const racedRead = thumbnails.read("raced-key", "small");
    await flushTimers(10);
    await thumbnails.record({
      images: [{ bytes: new Uint8Array([9]), size: "small" }],
      mimeType: "image/webp",
      rendererVersion: 1,
      status: "ready",
      storageKey: "raced-key",
    });
    readBlocked.resolve();
    expect(await racedRead).toBeNull();
    expect(
      commands.filter((cmd) => cmd.method === "deleteBlobThumbnail"),
    ).toHaveLength(0);
  });
});
