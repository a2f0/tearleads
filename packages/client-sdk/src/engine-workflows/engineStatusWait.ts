import type { EngineClient, EngineWasmSyncStatus } from "../engine";

export async function readEngineSyncStatus(
  client: EngineClient,
): Promise<EngineWasmSyncStatus | null> {
  const result = await client.dispatch({ method: "syncStatus" });
  return result.kind === "syncStatus" ? result.status : null;
}

type StatusTest = (status: EngineWasmSyncStatus) => boolean;

/** Watches for a status that `isWanted`, until `waitMs` has passed or `signal` aborts. */
function watchForStatus(
  client: EngineClient,
  isWanted: StatusTest,
  waitMs: number,
  signal: AbortSignal | undefined,
) {
  const watched = Promise.withResolvers<"gave-up" | "seen">();
  const giveUp = () => watched.resolve("gave-up");
  const unsubscribe = client.onSyncStatus((status) => {
    if (isWanted(status)) watched.resolve("seen");
  });
  const timer = setTimeout(giveUp, waitMs);
  if (signal?.aborted) giveUp();
  signal?.addEventListener("abort", giveUp, { once: true });
  return {
    promise: watched.promise,
    stop: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
      unsubscribe();
    },
  };
}

/**
 * The engine's status once `isWanted` holds for it, or "gave-up" if that takes
 * longer than `waitMs` or `signal` aborts first.
 */
export async function readStatusWhen(
  client: EngineClient,
  isWanted: StatusTest,
  waitMs: number,
  signal?: AbortSignal | undefined,
): Promise<EngineWasmSyncStatus | "gave-up" | null> {
  const deadline = Date.now() + waitMs;
  while (true) {
    if (signal?.aborted) return "gave-up";
    // Watch first, so a change during the read is not missed. The status seen
    // may be older than the read, so only a new read is trusted.
    const watch = watchForStatus(
      client,
      isWanted,
      Math.max(0, deadline - Date.now()),
      signal,
    );
    try {
      const status = await readEngineSyncStatus(client);
      if (status === null || isWanted(status)) return status;
      if ((await watch.promise) === "gave-up") return "gave-up";
    } finally {
      watch.stop();
    }
  }
}
