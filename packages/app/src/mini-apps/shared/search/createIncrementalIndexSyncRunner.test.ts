import { describe, expect, test } from "bun:test";
import {
  createIncrementalIndexSyncRunner,
  type IncrementalIndexBackfillEvent,
  type IncrementalIndexBackfillProgress,
  type IncrementalIndexBackfillStatus,
} from "./createIncrementalIndexSyncRunner";

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe("createIncrementalIndexSyncRunner", () => {
  test("coalesces concurrent schedules into one follow-up pass and merges forceRefresh", async () => {
    const events: IncrementalIndexBackfillEvent[] = [];
    const progressSeen: IncrementalIndexBackfillProgress[] = [];
    let refreshCount = 0;
    const runs: Array<{
      readonly onProgress?:
        | ((progress: IncrementalIndexBackfillProgress) => void)
        | undefined;
      readonly resolver: PromiseWithResolvers<IncrementalIndexBackfillStatus>;
    }> = [];

    const controller = new AbortController();
    const runner = createIncrementalIndexSyncRunner({
      bumpRefresh: () => {
        refreshCount += 1;
      },
      dispatchBackfill: (event) => events.push(event),
      ensureIndex: (options) => {
        const resolver =
          Promise.withResolvers<IncrementalIndexBackfillStatus>();
        runs.push({ onProgress: options.onProgress, resolver });
        return resolver.promise;
      },
      errorLogMessage: "Test: failed.",
      logError: () => undefined,
      onProgress: (progress) => progressSeen.push(progress),
      signal: controller.signal,
    });

    runner.schedule({ forceRefresh: false, reportProgress: true });
    runner.schedule({ forceRefresh: true, reportProgress: false });
    runner.schedule({ forceRefresh: false, reportProgress: false });
    expect(runs).toHaveLength(1);

    runs[0]?.onProgress?.({ indexedCount: 1, totalCount: 3 });
    expect(progressSeen).toEqual([{ indexedCount: 1, totalCount: 3 }]);

    runs[0]?.resolver.resolve({
      aborted: false,
      indexedCount: 3,
      indexedThisRun: 0,
      totalCount: 3,
    });
    await flushAsync();

    // First pass had indexedThisRun=0 and forceRefresh=false so no refresh yet,
    // and queued schedules coalesced into exactly one follow-up pass.
    expect(refreshCount).toBe(0);
    expect(runs).toHaveLength(2);
    expect(runs[1]?.onProgress).toBeUndefined();

    // Second pass inherited forceRefresh=true from the coalesced queue.
    runs[1]?.resolver.resolve({
      aborted: false,
      indexedCount: 3,
      indexedThisRun: 0,
      totalCount: 3,
    });
    await flushAsync();
    expect(refreshCount).toBe(1);
    expect(events.map((event) => event.type)).toEqual([
      "progress",
      "complete",
      "complete",
    ]);
  });

  test("resets on aborted initial progress run, skips reset when reportProgress is false, and logs failures", async () => {
    const events: IncrementalIndexBackfillEvent[] = [];
    const logged: Array<{ error: unknown; message: string }> = [];
    let nextResult: () => Promise<IncrementalIndexBackfillStatus> =
      async () => ({
        aborted: true,
        indexedCount: 0,
        indexedThisRun: 0,
        totalCount: 5,
      });

    const runner = createIncrementalIndexSyncRunner({
      bumpRefresh: () => undefined,
      dispatchBackfill: (event) => events.push(event),
      ensureIndex: () => nextResult(),
      errorLogMessage: "Index failed.",
      logError: (message, error) => logged.push({ error, message }),
      signal: new AbortController().signal,
    });

    runner.schedule({ forceRefresh: false, reportProgress: true });
    await flushAsync();
    expect(events).toEqual([{ type: "reset" }]);

    runner.schedule({ forceRefresh: false, reportProgress: false });
    await flushAsync();
    expect(events).toEqual([{ type: "reset" }]);

    nextResult = () => Promise.reject(new Error("sqlite busy"));
    runner.schedule({ forceRefresh: false, reportProgress: false });
    await flushAsync();
    expect(logged).toHaveLength(1);
    expect(logged[0]?.message).toBe("Index failed.");
    expect(events.at(-1)).toEqual({ message: "sqlite busy", type: "fail" });
  });

  test("stays silent after dispose even when an in-flight run later settles or reports progress", async () => {
    const events: IncrementalIndexBackfillEvent[] = [];
    let refreshCount = 0;
    let disposedCallbackCount = 0;
    let capturedOnProgress:
      | ((progress: IncrementalIndexBackfillProgress) => void)
      | undefined;
    const pending = Promise.withResolvers<IncrementalIndexBackfillStatus>();

    const runner = createIncrementalIndexSyncRunner({
      bumpRefresh: () => {
        refreshCount += 1;
      },
      dispatchBackfill: (event) => events.push(event),
      ensureIndex: (options) => {
        capturedOnProgress = options.onProgress;
        return pending.promise;
      },
      errorLogMessage: "Should not log.",
      logError: () => {
        throw new Error("Unexpected logError after dispose");
      },
      onDispose: () => {
        disposedCallbackCount += 1;
      },
      signal: new AbortController().signal,
    });

    runner.schedule({ forceRefresh: true, reportProgress: true });
    runner.dispose();
    expect(disposedCallbackCount).toBe(1);

    capturedOnProgress?.({ indexedCount: 1, totalCount: 2 });
    pending.resolve({
      aborted: false,
      indexedCount: 2,
      indexedThisRun: 2,
      totalCount: 2,
    });
    await flushAsync();

    // Subsequent schedule calls after dispose are ignored.
    runner.schedule({ forceRefresh: true, reportProgress: true });
    expect(events).toEqual([]);
    expect(refreshCount).toBe(0);
  });
});
