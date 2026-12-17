import type { EngineClient } from "../engine";
import { createClientQueue, raceWithAbort } from "./engineClientQueue";

const inFlightByClient = new WeakMap<EngineClient, Set<Promise<unknown>>>();
const enqueueStart = createClientQueue();

/**
 * Runs one attempt at a workflow, counting it as in flight until it ends. A
 * caller that was refused and waits to try again is not in flight.
 */
export function trackForegroundWork<T>(
  client: EngineClient,
  attempt: () => Promise<T>,
): Promise<T> {
  const inFlight = inFlightByClient.get(client) ?? new Set();
  inFlightByClient.set(client, inFlight);
  const running = attempt().finally(() => {
    inFlight.delete(running);
  });
  inFlight.add(running);
  return running;
}

/**
 * Runs `work` that would cut off requests in flight once this client has none,
 * and counts it as in flight, so that two such pieces of work never overlap.
 */
export async function interruptWhenSettled<T>(
  client: EngineClient,
  work: () => Promise<T>,
  signal?: AbortSignal | undefined,
): Promise<T> {
  for (
    let inFlight = inFlightByClient.get(client);
    inFlight && inFlight.size > 0;
    inFlight = inFlightByClient.get(client)
  ) {
    await raceWithAbort(Promise.allSettled(inFlight), signal);
  }
  // Nothing may be awaited between the check above and this.
  return trackForegroundWork(client, work);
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
