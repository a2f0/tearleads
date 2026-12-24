import type { EngineClient, EngineWasmSyncStatus } from "../engine";

export async function readEngineSyncStatus(
  client: EngineClient,
): Promise<EngineWasmSyncStatus | null> {
  const result = await client.dispatch({ method: "syncStatus" });
  return result.kind === "syncStatus" ? result.status : null;
}

/**
 * Watches for the first status that `isWanted`, until `waitMs` has passed or
 * `signal` aborts. `see` adds a status that the caller read itself, and `giveUp`
 * ends the wait.
 */
export function watchForStatus(
  client: EngineClient,
  isWanted: (status: EngineWasmSyncStatus) => boolean,
  waitMs: number,
  signal: AbortSignal | undefined,
) {
  const first = Promise.withResolvers<EngineWasmSyncStatus | "gave-up">();
  const giveUp = () => first.resolve("gave-up");
  const see = (status: EngineWasmSyncStatus) => {
    if (isWanted(status)) first.resolve(status);
  };
  const unsubscribe = client.onSyncStatus(see);
  const timer = setTimeout(giveUp, waitMs);
  if (signal?.aborted) giveUp();
  signal?.addEventListener("abort", giveUp, { once: true });
  return {
    giveUp,
    promise: first.promise,
    see,
    stop: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
      unsubscribe();
    },
  };
}
