import { computeRustRetryDelayMs } from "../coLocatedRustCoordinatorTypes";

const DEFAULT_RETRY_BASE_DELAY_MS = 250;

/**
 * How long the worker's script may stay silent before the tab asks for it once
 * more. A request that waits for a new service worker takes about a second, so
 * this is only reached if the request was lost or the connection is very slow.
 */
const DEFAULT_WORKER_LOAD_LIMIT_MS = 5_000;

/**
 * How long an engine has to run, in base retry delays, before its next crash
 * counts as the first one again: 10 seconds by default.
 */
const SETTLED_AFTER_BASE_DELAYS = 40;

/**
 * The leader's one timer, for the next moment it has to act by itself: to ask
 * for its worker again, to start after a failure, or to call its engine settled.
 */
export class CoLocatedRustRetryScheduler {
  private timerId: ReturnType<typeof setTimeout> | null = null;
  private readonly baseDelayMs: number;
  private readonly workerLoadLimitMs: number;

  constructor(options: {
    readonly retryBaseDelayMs?: number;
    readonly workerLoadLimitMs?: number;
  }) {
    this.baseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.workerLoadLimitMs =
      options.workerLoadLimitMs ?? DEFAULT_WORKER_LOAD_LIMIT_MS;
  }

  schedule(attempt: number, onFire: () => void): void {
    this.start(computeRustRetryDelayMs(this.baseDelayMs, attempt), onFire);
  }

  /** Runs `onSettled` unless the engine that has just opened fails before. */
  scheduleSettled(onSettled: () => void): void {
    this.start(this.baseDelayMs * SETTLED_AFTER_BASE_DELAYS, onSettled);
  }

  /** Runs `onOverdue` unless the worker's script is heard of before. */
  watchWorkerLoad(onOverdue: () => void): void {
    this.start(this.workerLoadLimitMs, onOverdue);
  }

  private start(delayMs: number, onFire: () => void): void {
    this.cancel();
    this.timerId = setTimeout(() => {
      this.timerId = null;
      onFire();
    }, delayMs);
  }

  cancel(): void {
    if (this.timerId !== null) {
      clearTimeout(this.timerId);
      this.timerId = null;
    }
  }
}
