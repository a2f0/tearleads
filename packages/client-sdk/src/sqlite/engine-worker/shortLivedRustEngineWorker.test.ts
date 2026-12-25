import { describe, expect, test } from "bun:test";
import { deleteBrowserRustEngineDatabase } from "./browserRustEngineCoordinator";
import { TestLockManager } from "./coLocatedEngine.testUtils";
import {
  DEFAULT_RUST_COMMAND_TIMEOUT_MS,
  DEFAULT_RUST_OPEN_TIMEOUT_MS,
} from "./coLocatedRustCoordinatorTypes";
import type { CoLocatedRustDedicatedWorker } from "./coLocatedRustWorkerProtocol";
import { askShortLivedRustEngineWorker } from "./shortLivedRustEngineWorker";

describe("short-lived Rust engine worker", () => {
  test("defaults to the cold-open timeout so slow script and WASM loads do not time out at 15s", async () => {
    const scheduledDelays: number[] = [];
    const originalSetTimeout = globalThis.setTimeout;
    const capturingSetTimeout = ((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === "number") scheduledDelays.push(delay);
      return originalSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout;
    globalThis.setTimeout = capturingSetTimeout;

    class AnsweringWorker implements CoLocatedRustDedicatedWorker {
      private onMessage: ((event: MessageEvent<unknown>) => void) | null = null;
      addEventListener(
        type: "message" | "error",
        listener:
          | ((event: MessageEvent<unknown>) => void)
          | ((e: Event) => void),
      ): void {
        if (type === "message") {
          this.onMessage = listener as (event: MessageEvent<unknown>) => void;
        }
      }
      removeEventListener(): void {}
      postMessage(): void {
        queueMicrotask(() =>
          this.onMessage?.(
            new MessageEvent("message", {
              data: { id: 1, ok: true, payload: { kind: "deleted" } },
            }),
          ),
        );
      }
      terminate(): void {}
    }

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
    const backing = new Uint8Array([1, 2, 3, 4, 5, 6]);
    const slicedFrame = backing.subarray(1, 5);
    let sawZeroedImmediately = false;
    class LateAndSliceWorker implements CoLocatedRustDedicatedWorker {
      private onMessage: ((event: MessageEvent<unknown>) => void) | null = null;
      private onError: ((event: Event) => void) | null = null;
      addEventListener(
        type: "message" | "error",
        listener:
          | ((event: MessageEvent<unknown>) => void)
          | ((e: Event) => void),
      ): void {
        if (type === "message") {
          this.onMessage = listener as (event: MessageEvent<unknown>) => void;
        } else {
          this.onError = listener as (event: Event) => void;
        }
      }
      removeEventListener(): void {}
      postMessage(): void {
        this.onError?.(new ErrorEvent("error", { message: "boom" }));
        this.onMessage?.(
          new MessageEvent("message", {
            data: {
              id: 1,
              ok: true,
              payload: { bytes: lateResponseBytes, kind: "rawProto" },
            },
          }),
        );
        throw new Error("postMessage failed");
      }
      terminate(): void {
        sawZeroedImmediately = slicedFrame.every((byte) => byte === 0);
      }
    }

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
    class DeleteWorker implements CoLocatedRustDedicatedWorker {
      private onMessage: ((event: MessageEvent<unknown>) => void) | null = null;
      private onError: ((event: Event) => void) | null = null;
      addEventListener(
        type: "message" | "error",
        listener:
          | ((event: MessageEvent<unknown>) => void)
          | ((e: Event) => void),
      ): void {
        if (type === "message") {
          this.onMessage = listener as (event: MessageEvent<unknown>) => void;
        } else {
          this.onError = listener as (event: Event) => void;
        }
      }
      removeEventListener(): void {}
      postMessage(): void {
        queueMicrotask(() => {
          if (shouldError) {
            this.onError?.(
              new ErrorEvent("error", { message: "worker crashed" }),
            );
          } else {
            this.onMessage?.(
              new MessageEvent("message", {
                data: { id: 1, ok: true, payload: { kind: "deleted" } },
              }),
            );
          }
        });
      }
      terminate(): void {
        terminatedCount += 1;
      }
    }

    const locks = new TestLockManager();
    await deleteBrowserRustEngineDatabase({
      dbName: "unopened-delete-test",
      locks,
      persistence: "opfs-sahpool",
      scopeKey: "unopened-scope",
      workerConstructor: DeleteWorker,
    });
    expect(terminatedCount).toBe(1);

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
  });
});
