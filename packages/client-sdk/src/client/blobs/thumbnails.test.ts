import { describe, expect, test } from "bun:test";
import type { BlobBytes } from "../../data/blobs/blobContracts";
import type {
  BlobThumbnailRenderer,
  ThumbnailDraw,
} from "../../data/blobs/blobThumbnails";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { Blobs } from "./index";
import {
  type AttachmentThumbnail,
  type ThumbnailBackend,
  type ThumbnailBackfillRunContext,
  Thumbnails,
} from "./thumbnails";

const DUMMY_RENDERER: BlobThumbnailRenderer = {
  render: async () => null,
};

function createFakeBackend(options?: {
  readonly clearCount?: number;
  readonly onBackfill?: (ctx: ThumbnailBackfillRunContext) => Promise<void>;
}) {
  const stored = new Map<string, AttachmentThumbnail>();
  const listeners = new Set<(storageKey: string | null) => void>();
  let clearCalls = 0;
  let backfillCalls = 0;

  const backend: ThumbnailBackend = {
    clear: async () => {
      clearCalls += 1;
      stored.clear();
      return options?.clearCount ?? 2;
    },
    read: async (storageKey, size) =>
      stored.get(`${storageKey}@${size}`) ?? null,
    runBackfillPass: async (ctx) => {
      backfillCalls += 1;
      await options?.onBackfill?.(ctx);
    },
    subscribeChanges: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    backend,
    backfillCalls: () => backfillCalls,
    clearCalls: () => clearCalls,
    emitChange: (storageKey: string | null) => {
      for (const listener of listeners) listener(storageKey);
    },
    stored,
  };
}

describe("Blobs", () => {
  test("does not eagerly create a sibling thumbnail blob store on identity switch", () => {
    const requestedNamespaces: string[] = [];
    const blobs = new Blobs(undefined, (namespace) => {
      requestedNamespaces.push(namespace);
      return createMemoryBlobStore();
    });

    blobs.useIdentityNamespace("fp-1");
    blobs.updateIdentityNamespace("fp-2");
    expect(requestedNamespaces).toEqual(["fp-1", "fp-2"]);
  });
});

describe("Thumbnails", () => {
  test("binds backend, delegates reads, forwards draws/logs, and exposes progress without run", async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    const draws: ThumbnailDraw[] = [];
    const changes: Array<string | null> = [];
    const phases: Array<Thumbnails["backfill"]> = [];

    let releasePass = () => {};
    const fake = createFakeBackend({
      onBackfill: async ({ onProgress, startDraws }) => {
        onProgress(1, 3);
        const run = startDraws("backfill");
        run.record({
          elapsedMs: 12,
          outcome: "drawn",
          renderMs: 8,
          sourceBytes: 1024,
          sourceType: "image/png",
          storeMs: 4,
          thumbnailBytes: 256,
          thumbnailType: "image/webp",
        });
        run.record({
          elapsedMs: 5,
          error: new Error("secret path leaked in message"),
          outcome: "failed",
          sourceBytes: 2048,
          sourceType: "application/pdf",
          stage: "render",
        });
        run.finish();
        await new Promise<void>((resolve) => {
          releasePass = resolve;
        });
      },
    });
    fake.stored.set("k1@small", {
      bytes: new Uint8Array([1, 2]) as BlobBytes,
      mimeType: "image/webp",
    });

    const thumbnails = new Thumbnails(DUMMY_RENDERER, true, {
      log: (message) => logs.push(message),
      logError: (message) => errors.push(message),
    });
    thumbnails.subscribe(() => phases.push(thumbnails.backfill));
    thumbnails.subscribeChanges((key) => changes.push(key));
    thumbnails.subscribeDraws((draw) => draws.push(draw));

    expect(await thumbnails.read("k1", "small")).toBeNull();
    expect(thumbnails.backfill).toEqual({ status: "waiting" });

    const unbind = thumbnails.bindBackend("db-1", fake.backend);
    expect(await thumbnails.read("k1", "small")).toEqual({
      bytes: new Uint8Array([1, 2]),
      mimeType: "image/webp",
    });
    expect(thumbnails.backfill).toEqual({
      done: 1,
      status: "running",
      total: 3,
    });
    expect("run" in thumbnails.backfill).toBe(false);
    expect(draws).toHaveLength(2);
    expect(logs.some((line) => line.includes("drew image/png"))).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).not.toContain("secret path");

    fake.emitChange("k1");
    expect(changes).toEqual([null, "k1"]);

    releasePass();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(thumbnails.backfill).toEqual({ status: "idle" });

    unbind();
    expect(thumbnails.backfill).toEqual({ status: "waiting" });
    expect(changes).toEqual([null, "k1", null]);
    expect(await thumbnails.read("k1", "small")).toBeNull();
  });

  test("clear aborts active pass, clears backend, emits null, and triggers redraw when enabled", async () => {
    const abortedSignals: boolean[] = [];
    const changes: Array<string | null> = [];
    let releaseFirst = () => {};
    const fake = createFakeBackend({
      clearCount: 5,
      onBackfill: async ({ signal }) => {
        if (abortedSignals.length === 0) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
            signal.addEventListener("abort", () => {
              abortedSignals.push(true);
              resolve();
            });
          });
        }
      },
    });

    const thumbnails = new Thumbnails(DUMMY_RENDERER, true);
    thumbnails.subscribeChanges((key) => changes.push(key));
    thumbnails.bindBackend("db-1", fake.backend);
    expect(fake.backfillCalls()).toBe(1);

    const cleared = await thumbnails.clear();
    expect(cleared).toBe(5);
    expect(fake.clearCalls()).toBe(1);
    expect(abortedSignals).toEqual([true]);
    expect(changes).toEqual([null, null]);
    expect(fake.backfillCalls()).toBe(2);
    releaseFirst();
  });

  test("host without a renderer stays off yet still reads and clears cached thumbnails", async () => {
    const fake = createFakeBackend({ clearCount: 1 });
    fake.stored.set("k1@small", {
      bytes: new Uint8Array([7]) as BlobBytes,
      mimeType: "image/webp",
    });

    const thumbnails = new Thumbnails(null, true);
    let notifications = 0;
    thumbnails.subscribe(() => {
      notifications += 1;
    });
    expect(thumbnails.backfill).toEqual({ status: "off" });
    expect(thumbnails.canClear).toBe(false);
    const unbind = thumbnails.bindBackend("db-1", fake.backend);
    expect(thumbnails.backfill).toEqual({ status: "off" });
    expect(thumbnails.canClear).toBe(true);
    expect(notifications).toBe(1);
    expect(fake.backfillCalls()).toBe(0);
    expect(await thumbnails.read("k1", "small")).not.toBeNull();
    expect(await thumbnails.clear()).toBe(1);
    expect(fake.backfillCalls()).toBe(0);

    unbind();
    expect(thumbnails.canClear).toBe(false);
    expect(notifications).toBe(2);
  });
});
