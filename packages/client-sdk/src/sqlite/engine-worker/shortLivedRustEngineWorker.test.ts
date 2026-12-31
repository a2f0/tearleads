import { describe, expect, test } from "bun:test";
import { deleteBrowserRustEngineDatabase } from "./browserRustEngineCoordinator";
import {
  DEFAULT_RUST_COMMAND_TIMEOUT_MS,
  DEFAULT_RUST_OPEN_TIMEOUT_MS,
} from "./coLocatedRustCoordinatorTypes";
import type { CoLocatedRustDedicatedWorker } from "./coLocatedRustWorkerProtocol";
import { createMemoryStorage } from "./loro-lifetime/loroHostLifetimeIntegration.testUtils";
import {
  loroMarkerScopeTag,
  VISIBLE_MARKER_PREFIX,
} from "./loro-lifetime/loroHostLifetimeStorage";
import { askShortLivedRustEngineWorker } from "./shortLivedRustEngineWorker";
import { TestLockManager } from "./tests/coLocatedEngine.testUtils";

interface StubWorkerHooks {
  readonly emitError: (event: Event) => void;
  readonly emitMessage: (data: unknown) => void;
}

function createStubWorkerClass(options: {
  readonly onPost: (hooks: StubWorkerHooks) => void;
  readonly onTerminate?: () => void;
}) {
  return class StubWorker implements CoLocatedRustDedicatedWorker {
    private onMessage: ((event: MessageEvent<unknown>) => void) | null = null;
    private onError: ((event: Event) => void) | null = null;
    addEventListener(
      type: "message" | "error",
      listener: ((event: MessageEvent<unknown>) => void) | ((e: Event) => void),
    ): void {
      if (type === "message") {
        this.onMessage = listener as (event: MessageEvent<unknown>) => void;
      } else {
        this.onError = listener as (event: Event) => void;
      }
    }
    removeEventListener(): void {}
    postMessage(): void {
      options.onPost({
        emitError: (event) => this.onError?.(event),
        emitMessage: (data) =>
          this.onMessage?.(new MessageEvent("message", { data })),
      });
    }
    terminate(): void {
      options.onTerminate?.();
    }
  };
}

describe("short-lived Rust engine worker", () => {
  test("defaults to the cold-open timeout so slow script and WASM loads do not time out at 15s", async () => {
    const scheduledDelays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === "number") scheduledDelays.push(delay);
      return originalSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout;

    const AnsweringWorker = createStubWorkerClass({
      onPost: ({ emitMessage }) =>
        queueMicrotask(() =>
          emitMessage({ id: 1, ok: true, payload: { kind: "deleted" } }),
        ),
    });

    try {
      const payload = await askShortLivedRustEngineWorker(
        { workerConstructor: AnsweringWorker },
        { id: 1, method: "close" },
        "cold load test",
      );
      expect(payload).toEqual({ kind: "deleted" });
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }

    expect(scheduledDelays).toContain(DEFAULT_RUST_OPEN_TIMEOUT_MS);
    expect(DEFAULT_RUST_OPEN_TIMEOUT_MS).toBeGreaterThan(
      DEFAULT_RUST_COMMAND_TIMEOUT_MS,
    );
  });

  test("wipes non-transferred frames, late responses, and sync error+throw", async () => {
    const lateResponseBytes = new Uint8Array([9, 8, 7, 6]);
    const slicedFrame = new Uint8Array([1, 2, 3, 4, 5, 6]).subarray(1, 5);
    let sawZeroedImmediately = false;
    const LateAndSliceWorker = createStubWorkerClass({
      onPost: ({ emitError, emitMessage }) => {
        emitError(new ErrorEvent("error", { message: "boom" }));
        emitMessage({
          id: 1,
          ok: true,
          payload: { bytes: lateResponseBytes, kind: "rawProto" },
        });
        throw new Error("postMessage failed");
      },
      onTerminate: () => {
        sawZeroedImmediately = slicedFrame.every((byte) => byte === 0);
      },
    });

    await expect(
      askShortLivedRustEngineWorker(
        { workerConstructor: LateAndSliceWorker },
        { bytes: slicedFrame, id: 1, method: "rawProto" },
        "short-lived test",
      ),
    ).rejects.toThrow("postMessage failed");
    expect(sawZeroedImmediately).toBe(true);
    expect(lateResponseBytes.every((byte) => byte === 0)).toBe(true);
  });

  test("unopened delete resolves on deleted and surfaces worker errors", async () => {
    let shouldError = false;
    let terminatedCount = 0;
    const DeleteWorker = createStubWorkerClass({
      onPost: ({ emitError, emitMessage }) =>
        queueMicrotask(() => {
          if (shouldError) {
            emitError(new ErrorEvent("error", { message: "worker crashed" }));
          } else {
            emitMessage({ id: 1, ok: true, payload: { kind: "deleted" } });
          }
        }),
      onTerminate: () => {
        terminatedCount += 1;
      },
    });

    const storage = createMemoryStorage();
    const { entries } = storage;
    const origStorage = Reflect.get(globalThis, "localStorage");
    Reflect.set(globalThis, "localStorage", storage);
    try {
      const targetKey = `${VISIBLE_MARKER_PREFIX}${loroMarkerScopeTag("unopened-delete-test")}:life-1`;
      const otherKey = `${VISIBLE_MARKER_PREFIX}${loroMarkerScopeTag("other-db-keep")}:life-2`;
      entries.set(targetKey, "1");
      entries.set(otherKey, "1");

      const locks = new TestLockManager();
      await deleteBrowserRustEngineDatabase({
        dbName: "unopened-delete-test",
        locks,
        persistence: "opfs-sahpool",
        scopeKey: "unopened-scope",
        workerConstructor: DeleteWorker,
      });
      expect(terminatedCount).toBe(1);
      expect(entries.has(targetKey)).toBe(false);
      expect(entries.has(otherKey)).toBe(true);

      entries.set(targetKey, "1");
      shouldError = true;
      await expect(
        deleteBrowserRustEngineDatabase({
          dbName: "unopened-delete-test",
          locks,
          persistence: "opfs-sahpool",
          scopeKey: "unopened-scope",
          workerConstructor: DeleteWorker,
        }),
      ).rejects.toThrow("worker crashed");
      expect(terminatedCount).toBe(2);
      expect(entries.has(targetKey)).toBe(true);
      expect(entries.has(otherKey)).toBe(true);
    } finally {
      Reflect.set(globalThis, "localStorage", origStorage);
    }
  });
});
