import type { EngineClient, EngineWasmSyncStatus } from "../engine";

export async function readEngineSyncStatus(
  client: EngineClient,
): Promise<EngineWasmSyncStatus | null> {
  const result = await client.dispatch({ method: "syncStatus" });
  return result.kind === "syncStatus" ? result.status : null;
}

/**
 * Watches for any status in which no renewal is under way, until `waitMs` has
 * passed or `signal` aborts. A logout is not looked for, since the caller
 * ignores its result by then.
 */
function watchForSettledRenewal(
  client: EngineClient,
  waitMs: number,
  signal: AbortSignal | undefined,
) {
  const settled = Promise.withResolvers<"gave-up" | "settled">();
  const giveUp = () => settled.resolve("gave-up");
  const unsubscribe = client.onSyncStatus((status) => {
    if (status.sessionStanding !== "renewing") settled.resolve("settled");
  });
  const timer = setTimeout(giveUp, waitMs);
  if (signal?.aborted) giveUp();
  signal?.addEventListener("abort", giveUp, { once: true });
  return {
    promise: settled.promise,
    stop: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", giveUp);
      unsubscribe();
    },
  };
}

/**
 * The engine's status once no renewal is under way, or "renewing" if that takes
 * longer than `waitMs` or `signal` aborts first.
 */
export async function readSettledStatus(
  client: EngineClient,
  waitMs: number,
  signal?: AbortSignal | undefined,
): Promise<EngineWasmSyncStatus | "renewing" | null> {
  const deadline = Date.now() + waitMs;
  while (true) {
    if (signal?.aborted) return "renewing";
    // Watch first, so a renewal that settles during the read is not missed. The
    // status seen may be older than the read, so only a new read is trusted.
    const watch = watchForSettledRenewal(
      client,
      Math.max(0, deadline - Date.now()),
      signal,
    );
    try {
      const status = await readEngineSyncStatus(client);
      if (status?.sessionStanding !== "renewing") return status;
      if ((await watch.promise) === "gave-up") return "renewing";
    } finally {
      watch.stop();
    }
  }
}
