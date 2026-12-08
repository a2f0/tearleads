import type { Tearleads } from "@tearleads/client-sdk";

export type ExpectedSeedFailure =
  | "verified purge"
  | "recovered stale target"
  | "refused stale bind";

export interface SeedTracer {
  event(message: string): void;
  span<T>(name: string, work: () => Promise<T>): Promise<T>;
}

export interface SeedSession {
  /**
   * Throws when an unrecovered (reported) API failure occurred during this run
   * (CLI sessions also fail on logged SDK errors): a listing read then may be
   * partial.
   */
  assertNoFailures(): void;
  /** Records an expected handled conflict or verified purge for seed tracing. */
  recordExpectedSeedFailure(reason: ExpectedSeedFailure): void;
  readonly sdk: Tearleads;
  readonly signal: AbortSignal;
  readonly tracer: SeedTracer;
  /** Optional host hook to trace sync-lane transitions during folder pulls. */
  readonly traceSync?:
    | ((sdk: Tearleads, tracer: SeedTracer) => () => void)
    | undefined;
  readonly userId?: string | undefined;
}

export interface SeedProgressUpdate {
  readonly completed?: number | undefined;
  readonly step: string;
  readonly total?: number | undefined;
}

export type SeedProgressCallback = (update: SeedProgressUpdate) => void;

export function createSeedAbortError(): DOMException {
  return new DOMException("Seeding was cancelled.", "AbortError");
}

export function isSeedAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException || error instanceof Error) &&
    error.name === "AbortError"
  );
}

export function throwIfSeedAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createSeedAbortError();
  }
}

/** Browser- and Bun-safe abortable delay (replaces `Bun.sleep`). */
export function sleepWithAbort(
  ms: number,
  signal?: AbortSignal | undefined,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createSeedAbortError());
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createSeedAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Awaits a sync-coordinator `waitForIdle` call while racing `signal` so user
 * cancellation settles immediately instead of waiting for long sync timeouts.
 * The underlying `waitForIdle` promise continues until idle or timeout and
 * detaches its abort listener on settlement.
 */
export async function waitForIdleWithAbort(
  waitForIdle: (options: { timeoutMs: number }) => Promise<boolean>,
  timeoutMs: number,
  signal?: AbortSignal | undefined,
): Promise<boolean> {
  throwIfSeedAborted(signal);
  if (!signal) {
    return waitForIdle({ timeoutMs });
  }
  return new Promise<boolean>((resolve, reject) => {
    const onAbort = () => reject(createSeedAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    waitForIdle({ timeoutMs }).then(
      (idle) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) {
          reject(createSeedAbortError());
        } else {
          resolve(idle);
        }
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
