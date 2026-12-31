import { describe, expect, test } from "bun:test";
import {
  BLOB_THUMBNAIL_MAX_SOURCE_BYTES,
  type BlobBytes,
  type BlobThumbnailRenderer,
  createEngineClient,
  type EngineClient,
  type EngineClientCommand,
  type EngineClientCommandResult,
  type EngineTransport,
  type EngineTransportPushHandlers,
  type ThumbnailDraw,
  Thumbnails,
} from "@tearleads/client-sdk";
import type { EngineBlobThumbnailCandidate } from "@tearleads/core/engine-wasm";
import {
  APP_THUMBNAIL_RENDERER_VERSION,
  bindEngineThumbnails,
} from "./engineThumbnailBackfill";
import { getOrCreateEngineThumbnails } from "./engineThumbnails";

function createTestEngineClient(
  handler: (
    command: EngineClientCommand,
  ) => EngineClientCommandResult | Promise<EngineClientCommandResult>,
) {
  const pushHandlers = new Set<EngineTransportPushHandlers>();
  const commands: EngineClientCommand[] = [];
  const revisions = new Map<string, number>();

  const emitInvalidation = (slices: ReadonlyArray<string>) => {
    for (const slice of slices) {
      revisions.set(slice, (revisions.get(slice) ?? 0) + 1);
    }
    for (const listener of Array.from(pushHandlers)) {
      listener.onInvalidateSlices?.(slices);
    }
  };

  const transport: EngineTransport = {
    execute: async (command) => {
      commands.push(command);
      if (command.method === "getSliceSnapshot") {
        const rev = revisions.get(command.slice) ?? 0;
        return {
          kind: "sliceSnapshot",
          snapshot: {
            revision: rev,
            slice: command.slice,
            state: {},
          } as Extract<
            EngineClientCommandResult,
            { readonly kind: "sliceSnapshot" }
          >["snapshot"],
        };
      }
      return await handler(command);
    },
    subscribePushEvents: (handlers) => {
      pushHandlers.add(handlers);
      return () => {
        pushHandlers.delete(handlers);
      };
    },
  };

  const client: EngineClient = createEngineClient(transport);
  return { client, commands, emitInvalidation };
}

function flushTimers(ms = 20): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("getOrCreateEngineThumbnails read batching and coalescing", () => {
  test("coalesces duplicate concurrent reads, bounds concurrency, and invalidates on mutation", async () => {
    let activeMetaCalls = 0;
    let maxActiveMetaCalls = 0;
    const releaseQueue: Array<() => void> = [];
    let readVersion = 1;
    let metaReads = 0;

    const { client, commands } = createTestEngineClient(async (command) => {
      if (command.method === "getBlobThumbnail") {
        metaReads += 1;
        const mimeType = `image/webp;v=${readVersion}`;
        activeMetaCalls += 1;
        maxActiveMetaCalls = Math.max(maxActiveMetaCalls, activeMetaCalls);
        await new Promise<void>((resolve) => {
          releaseQueue.push(resolve);
        });
        activeMetaCalls -= 1;
        return {
          kind: "blobThumbnail",
          thumbnail: {
            attemptCount: 0,
            mimeType,
            nextRetryAtMs: null,
            rendererVersion: 1,
            status: "ready",
            storageKey: command.storageKey,
          },
        };
      }
      if (command.method === "readBlob") {
        return {
          bytes: new Uint8Array([readVersion]),
          kind: "blobRead",
          storageKey: command.storageKey,
        };
      }
      if (command.method === "clearBlobThumbnails") {
        return { clearedCount: 1, kind: "blobThumbnailsCleared" };
      }
      throw new Error(`Unexpected command: ${command.method}`);
    });

    const service = getOrCreateEngineThumbnails(client);

    // Fire 10 reads across 8 distinct keys (k1 repeated 3 times).
    const keys = ["k1", "k1", "k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8"];
    const pending = keys.map((key) => service.read(key, "small"));

    // Only 6 distinct reads enter the bridge concurrently; duplicate k1 shares one.
    await Promise.resolve();
    expect(maxActiveMetaCalls).toBe(6);

    const drainReleaseQueue = async () => {
      for (let round = 0; round < 10; round += 1) {
        while (releaseQueue.length > 0) {
          releaseQueue.shift()?.();
        }
        await flushTimers(1);
        if (releaseQueue.length === 0) break;
      }
    };
    await drainReleaseQueue();
    const results = await Promise.all(pending);
    expect(results.every((item) => item?.bytes[0] === 1)).toBe(true);
    expect(maxActiveMetaCalls).toBe(6);
    expect(
      commands.filter((cmd) => cmd.method === "getBlobThumbnail"),
    ).toHaveLength(8);

    // Clearing bumps generation so a read started after clear never reuses an older promise.
    const metaBefore = metaReads;
    const inFlightBeforeClear = service.read("k1", "small");
    await flushTimers(1);
    readVersion = 2;
    await service.clear();
    const afterClear = service.read("k1", "small");
    expect(afterClear).not.toBe(inFlightBeforeClear);
    await flushTimers(1);
    await drainReleaseQueue();
    expect(metaReads - metaBefore).toBe(2);
    expect((await inFlightBeforeClear)?.mimeType).toBe("image/webp;v=1");
    expect((await afterClear)?.mimeType).toBe("image/webp;v=2");
  });
});

describe("bindEngineThumbnails", () => {
  test("short-circuits >64 MiB without readBlob, avoids async self-triggers, skips unheld blobs, and logs draws", async () => {
    const blobs = new Map<string, Uint8Array>([
      ["k-ok", new Uint8Array([1, 2, 3])],
      ["k-fail", new Uint8Array([4, 5, 6])],
      ["k-refuse", new Uint8Array([7, 8, 9])],
    ]);
    const recorded: Array<{
      readonly mimeType: string | null;
      readonly rendererVersion: number | undefined;
      readonly status: string;
      readonly storageKey: string;
    }> = [];
    const readKeys: string[] = [];
    let listCalls = 0;

    let candidates: EngineBlobThumbnailCandidate[] = [
      {
        byteLength: BLOB_THUMBNAIL_MAX_SOURCE_BYTES + 1,
        mimeType: "image/png",
        storageKey: "k-big",
      },
      { byteLength: 512, mimeType: "image/png", storageKey: "k-unheld" },
      { byteLength: 100, mimeType: "image/png", storageKey: "k-ok" },
      { byteLength: 200, mimeType: "application/pdf", storageKey: "k-fail" },
      { byteLength: 150, mimeType: "image/png", storageKey: "k-refuse" },
    ];

    const { client, commands, emitInvalidation } = createTestEngineClient(
      (command) => {
        switch (command.method) {
          case "listBlobsNeedingThumbnails":
            listCalls += 1;
            expect(command.rendererVersion).toBe(
              APP_THUMBNAIL_RENDERER_VERSION,
            );
            return {
              kind: "blobsNeedingThumbnails",
              result: { candidates, totalCount: candidates.length },
            };
          case "readBlob":
            readKeys.push(command.storageKey);
            return {
              bytes: blobs.get(command.storageKey) ?? null,
              kind: "blobRead",
              storageKey: command.storageKey,
            };
          case "writeBlob":
            blobs.set(command.storageKey, command.bytes);
            return {
              byteLength: command.bytes.byteLength,
              kind: "blobWritten",
              storageKey: command.storageKey,
            };
          case "recordBlobThumbnail": {
            recorded.push({
              mimeType: command.mimeType,
              rendererVersion: command.rendererVersion,
              status: command.status,
              storageKey: command.storageKey,
            });
            candidates = candidates.filter(
              (item) => item.storageKey !== command.storageKey,
            );
            // Real Rust engine asynchronously emits explorer + document-session invalidations.
            queueMicrotask(() =>
              emitInvalidation(["explorer", "document-session"]),
            );
            return {
              kind: "blobThumbnail",
              thumbnail: {
                attemptCount: command.status === "retryable" ? 1 : 0,
                mimeType: command.mimeType,
                nextRetryAtMs:
                  command.status === "retryable" ? Date.now() + 60_000 : null,
                rendererVersion: command.rendererVersion ?? 0,
                status: command.status,
                storageKey: command.storageKey,
              },
            };
          }
          case "clearBlobThumbnails":
            queueMicrotask(() =>
              emitInvalidation(["explorer", "document-session"]),
            );
            return { clearedCount: 3, kind: "blobThumbnailsCleared" };
          default:
            throw new Error(`Unexpected command: ${command.method}`);
        }
      },
    );

    const renderer: BlobThumbnailRenderer = {
      render: async ({ mimeType, source }) => {
        const bytes = await source.read(0, source.byteLength);
        if (bytes[0] === 4) {
          const err = new Error("worker failed");
          err.name = "UnknownErrorException";
          throw err;
        }
        if (bytes[0] === 7) {
          return { errorName: "EncodingError", refused: "undecodable" };
        }
        expect(mimeType).toBe("image/png");
        return {
          images: [
            new Uint8Array([10]) as BlobBytes,
            new Uint8Array([20]) as BlobBytes,
          ],
          mimeType: "image/webp",
        };
      },
    };

    const draws: ThumbnailDraw[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const facade = new Thumbnails(renderer, true, {
      log: (msg) => logs.push(msg),
      logError: (msg) => errors.push(msg),
    });
    facade.subscribeDraws((draw) => draws.push(draw));

    const cleanup = bindEngineThumbnails({
      debounceMs: 5,
      engineClient: client,
      thumbnailsFacade: facade,
    });

    await flushTimers(50);

    // >64 MiB was never read from blob storage.
    expect(readKeys).not.toContain("k-big");
    // Async explorer/document-session invalidations from recordBlobThumbnail did NOT self-trigger.
    expect(listCalls).toBe(1);
    expect(recorded).toEqual([
      {
        mimeType: null,
        rendererVersion: APP_THUMBNAIL_RENDERER_VERSION,
        status: "unrenderable",
        storageKey: "k-big",
      },
      {
        mimeType: "image/webp",
        rendererVersion: APP_THUMBNAIL_RENDERER_VERSION,
        status: "ready",
        storageKey: "k-ok",
      },
      {
        mimeType: null,
        rendererVersion: APP_THUMBNAIL_RENDERER_VERSION,
        status: "retryable",
        storageKey: "k-fail",
      },
      {
        mimeType: null,
        rendererVersion: APP_THUMBNAIL_RENDERER_VERSION,
        status: "unrenderable",
        storageKey: "k-refuse",
      },
    ]);
    expect(recorded.some((row) => row.storageKey === "k-unheld")).toBe(false);
    expect(draws.map((d) => d.outcome)).toEqual([
      "refused",
      "drawn",
      "failed",
      "refused",
    ]);
    expect(logs.some((line) => line.includes("drew image/png"))).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("UnknownErrorException");

    // Empty sync status ticks (`sync-queues` without `explorer`) must not rescan.
    const listCallsBeforeTick = listCalls;
    emitInvalidation(["runtime", "sync-queues", "system-monitor"]);
    await flushTimers(30);
    expect(listCalls).toBe(listCallsBeforeTick);
    expect(commands.some((cmd) => cmd.method === "getSliceSnapshot")).toBe(
      false,
    );

    // Manual requestBackfill skips k-unheld without hitting blob storage or
    // reporting a bogus total > 0 for an all-unheld pass.
    const unheldPassTotals: number[] = [];
    const unsubProgress = facade.subscribe(() => {
      if (facade.backfill.status === "running" && facade.backfill.total > 0) {
        unheldPassTotals.push(facade.backfill.total);
      }
    });
    readKeys.length = 0;
    facade.requestBackfill();
    await flushTimers(30);
    unsubProgress();
    expect(readKeys).toEqual([]);
    expect(unheldPassTotals).toEqual([]);

    // Once attachment download invalidates explorer + sync-queues, unheldKeys clears and k-unheld draws.
    blobs.set("k-unheld", new Uint8Array([1, 2, 3]));
    emitInvalidation(["explorer", "sync-queues"]);
    await flushTimers(50);
    expect(readKeys).toContain("k-unheld");
    expect(recorded.at(-1)).toEqual({
      mimeType: "image/webp",
      rendererVersion: APP_THUMBNAIL_RENDERER_VERSION,
      status: "ready",
      storageKey: "k-unheld",
    });

    // Clear resets cache and triggers a fresh pass once without duplicate null events.
    const changeEvents: Array<string | null> = [];
    facade.subscribeChanges((key) => changeEvents.push(key));
    const cleared = await facade.clear();
    expect(cleared).toBe(3);
    expect(changeEvents).toEqual([null]);

    cleanup();
  });

  test("wakes on staggered retry cooldowns for multiple failing sources and continues past record errors", async () => {
    const startMs = Date.now();
    const dueAt = new Map<string, number>();
    const attempts = new Map<string, number>();
    const settled = new Set<string>();
    const allCandidates: ReadonlyArray<EngineBlobThumbnailCandidate> = [
      { byteLength: 50, mimeType: "image/svg+xml", storageKey: "k-bad-record" },
      { byteLength: 100, mimeType: "application/pdf", storageKey: "k-first" },
      { byteLength: 100, mimeType: "application/pdf", storageKey: "k-second" },
    ];

    const { client } = createTestEngineClient((command) => {
      switch (command.method) {
        case "listBlobsNeedingThumbnails": {
          const currentNow = Date.now();
          const eligible = allCandidates.filter((item) => {
            if (settled.has(item.storageKey)) return false;
            const retryAt = dueAt.get(item.storageKey);
            return retryAt === undefined || retryAt <= currentNow;
          });
          return {
            kind: "blobsNeedingThumbnails",
            result: { candidates: eligible, totalCount: eligible.length },
          };
        }
        case "readBlob":
          return {
            bytes: new Uint8Array([1, 2, 3]),
            kind: "blobRead",
            storageKey: command.storageKey,
          };
        case "writeBlob":
          return {
            byteLength: command.bytes.byteLength,
            kind: "blobWritten",
            storageKey: command.storageKey,
          };
        case "recordBlobThumbnail": {
          if (command.storageKey === "k-bad-record") {
            settled.add(command.storageKey);
            throw new Error("transient sqlite write error");
          }
          if (command.status === "ready") {
            settled.add(command.storageKey);
            dueAt.delete(command.storageKey);
            return {
              kind: "blobThumbnail",
              thumbnail: {
                attemptCount: 0,
                mimeType: command.mimeType,
                nextRetryAtMs: null,
                rendererVersion: command.rendererVersion ?? 0,
                status: "ready",
                storageKey: command.storageKey,
              },
            };
          }
          const nextDue =
            command.storageKey === "k-first" ? startMs + 30 : startMs + 75;
          dueAt.set(command.storageKey, nextDue);
          return {
            kind: "blobThumbnail",
            thumbnail: {
              attemptCount: 1,
              mimeType: null,
              nextRetryAtMs: nextDue,
              rendererVersion: command.rendererVersion ?? 0,
              status: "retryable",
              storageKey: command.storageKey,
            },
          };
        }
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
    });

    const renderer: BlobThumbnailRenderer = {
      render: async ({ source }) => {
        await source.read(0, 1);
        const key =
          attempts.get("k-first") === undefined
            ? "k-first"
            : attempts.get("k-second") === undefined
              ? "k-second"
              : settled.has("k-first")
                ? "k-second"
                : "k-first";
        const count = (attempts.get(key) ?? 0) + 1;
        attempts.set(key, count);
        if (count === 1) {
          throw new Error("transient worker failure");
        }
        return {
          images: [
            new Uint8Array([1]) as BlobBytes,
            new Uint8Array([2]) as BlobBytes,
          ],
          mimeType: "image/webp",
        };
      },
    };

    const facade = new Thumbnails(renderer, true);
    const cleanup = bindEngineThumbnails({
      debounceMs: 5,
      engineClient: client,
      minRetryDelayMs: 5,
      thumbnailsFacade: facade,
    });

    // Wait enough time for both staggered timers (30ms and 75ms) to fire without
    // any external slice invalidations.
    await flushTimers(160);

    expect(settled.has("k-first")).toBe(true);
    expect(settled.has("k-second")).toBe(true);
    expect(attempts.get("k-first")).toBe(2);
    expect(attempts.get("k-second")).toBe(2);
    cleanup();
  });
});
