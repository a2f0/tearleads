import type { EngineClient } from "../engine";
import { createClientQueue, raceWithAbort } from "./engineClientQueue";

interface ForegroundWork {
  /** Attempts at workflows, and interrupting work, that have begun. */
  readonly inFlight: Set<Promise<unknown>>;
  /** Settles once no interrupting work is waiting or running. */
  interrupting: Promise<void> | null;
  /** Interrupting work that has begun, which even a sign-out waits for. */
  running: Promise<unknown> | null;
}

const ABORTED = "Remote engine workflow aborted.";

const workByClient = new WeakMap<EngineClient, ForegroundWork>();
const enqueueStart = createClientQueue();

function workOf(client: EngineClient): ForegroundWork {
  let work = workByClient.get(client);
  if (!work) {
    work = { inFlight: new Set(), interrupting: null, running: null };
    workByClient.set(client, work);
  }
  return work;
}

/**
 * Runs one attempt at a workflow, counting it as in flight until it ends. A
 * caller that was refused and waits to try again is not in flight. The attempt
 * begins only once no interrupting work is waiting or running, because that work
 * would cut it off. A sign-out `preempts`: it passes work that still waits for
 * requests to end, since it ends them itself.
 */
export async function trackForegroundWork<T>(
  client: EngineClient,
  attempt: () => Promise<T>,
  signal?: AbortSignal | undefined,
  preempts = false,
): Promise<T> {
  const work = workOf(client);
  for (
    let barrier = preempts ? work.running : work.interrupting;
    barrier;
    barrier = preempts ? work.running : work.interrupting
  ) {
    await raceWithAbort(
      barrier.catch(() => undefined),
      signal,
    );
  }
  if (signal?.aborted) throw new Error(ABORTED);
  // Nothing may be awaited between the loop above and this.
  const running = attempt().finally(() => {
    work.inFlight.delete(running);
  });
  work.inFlight.add(running);
  return running;
}

/**
 * Runs `work` that would cut off requests in flight, once this client has none.
 * New attempts wait from the moment this is called, so steady reads cannot hold
 * it off, and two such pieces of work take turns.
 */
export async function interruptWhenSettled<T>(
  client: EngineClient,
  work: () => Promise<T>,
  signal?: AbortSignal | undefined,
): Promise<T> {
  const state = workOf(client);
  const previous = state.interrupting;
  const done = Promise.withResolvers<void>();
  // Stands until this and all earlier interrupting work has ended, even if this
  // caller gives up while the earlier work still runs.
  const barrier = (previous ?? Promise.resolve())
    .then(() => done.promise)
    .then(() => {
      if (state.interrupting === barrier) state.interrupting = null;
    });
  state.interrupting = barrier;
  try {
    if (previous) await raceWithAbort(previous, signal);
    while (state.inFlight.size > 0) {
      await raceWithAbort(Promise.allSettled(state.inFlight), signal);
    }
    if (signal?.aborted) throw new Error(ABORTED);
    const running = work();
    state.running = running;
    try {
      return await running;
    } finally {
      // Only work that began clears this, so that a caller which gave up while
      // queued leaves the work before it marked as running.
      state.running = null;
    }
  } finally {
    done.resolve();
  }
}

/**
 * Runs `start`, which may dispatch `syncStart`. Starting with another config
 * replaces the engine's sync runtime and whatever it has in flight, such as a
 * sign-in, so this waits for foreground workflows in flight. It does not wait for
 * callers that are still trying to get their turn.
 */
export function runEngineSyncStart<T>(
  client: EngineClient,
  start: () => Promise<T>,
  signal?: AbortSignal | undefined,
): Promise<T> {
  return enqueueStart(
    client,
    () => interruptWhenSettled(client, start, signal),
    signal,
  );
}
