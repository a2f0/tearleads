import type { EngineClient } from "../engine";

const ABORTED = "Remote engine workflow aborted.";

export function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    // Attach a handler so an already-started rejected promise never surfaces
    // as an unhandled rejection after we return the abort error immediately.
    void promise.catch(() => undefined);
    return Promise.reject(new Error(ABORTED));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(ABORTED));
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Runs `work`, unless `signal` aborted first. */
export function runUnlessAborted<T>(
  work: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  return signal?.aborted
    ? Promise.reject(new Error(ABORTED))
    : raceWithAbort(work(), signal);
}

export type EnqueueForClient = <T>(
  client: EngineClient,
  work: () => Promise<T>,
  signal?: AbortSignal | undefined,
) => Promise<T>;

/** Creates a queue that runs one piece of work at a time for each client. */
export function createClientQueue(): EnqueueForClient {
  const tails = new WeakMap<EngineClient, Promise<void>>();
  return (client, work, signal) => {
    if (signal?.aborted) {
      return Promise.reject(new Error(ABORTED));
    }
    const previous = tails.get(client) ?? Promise.resolve();
    const guardedWork = () => {
      if (signal?.aborted) {
        return Promise.reject(new Error(ABORTED));
      }
      return work();
    };
    const next = previous.then(guardedWork, guardedWork);
    tails.set(
      client,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    // If `signal` aborts while queued behind a slow head-of-line request, reject
    // the caller promptly instead of blocking until the earlier one settles.
    return raceWithAbort(next, signal);
  };
}
