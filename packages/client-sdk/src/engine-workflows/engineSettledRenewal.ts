import type { EngineClient, EngineWasmSyncStatus } from "../engine";
import { readEngineSyncStatus, watchForStatus } from "./engineStatusWait";

const isSettled = (status: EngineWasmSyncStatus) =>
  status.sessionStanding !== "renewing";

/**
 * The engine's status once no renewal is under way, or "renewing" if that takes
 * longer than `waitMs` or `signal` aborts first. A logout is not looked for,
 * since the caller ignores its result by then.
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
    const watch = watchForStatus(
      client,
      isSettled,
      Math.max(0, deadline - Date.now()),
      signal,
    );
    try {
      const status = await readEngineSyncStatus(client);
      if (status === null || isSettled(status)) return status;
      if ((await watch.promise) === "gave-up") return "renewing";
    } finally {
      watch.stop();
    }
  }
}
