import type { EngineWasmRefreshRootLaneOptions } from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { EngineRemoteWorkflowOptions } from "../engineRemoteWorkflow";
import { readEngineSyncStatus, watchForStatus } from "../engineStatusWait";

const DEFAULT_ROOT_REFRESH_TIMEOUT_MS = 30_000;
const POLICY_CACHE_CLEAR_LANE = "policy_cache_clear";

const generationOf = (status: EngineWasmSyncStatus) =>
  status.rootListingConfirmedGeneration ?? 0;

function isSyncUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("sync_logged_out") ||
    message.includes("sync_not_authenticated") ||
    message.includes("sync_not_initialized") ||
    message.includes("sync_offline")
  );
}

/**
 * Has the engine list the roots again. Returns whether the server has confirmed
 * the listing before `timeoutMs` passed or `signal` aborted.
 *
 * The engine answers once the refresh has begun, so the listing that its answer
 * shows is the one from before. A refresh that is asked for while this one runs
 * takes it over, with everything that it was to list. One that begins after
 * this one failed does not, so the first status that shows an end decides.
 */
export async function runEngineRefreshRootLane(
  client: EngineClient,
  options: EngineWasmRefreshRootLaneOptions &
    Pick<EngineRemoteWorkflowOptions, "signal" | "timeoutMs"> = {},
): Promise<boolean> {
  const {
    signal,
    timeoutMs = DEFAULT_ROOT_REFRESH_TIMEOUT_MS,
    ...refresh
  } = options;
  if (signal?.aborted) return false;
  // What has reached the engine by now is handled first. After the message that
  // the connection is open, the engine lists the roots by itself. If that comes
  // while this refresh runs, they are listed twice.
  await readEngineSyncStatus(client).catch(() => null);
  if (signal?.aborted) return false;
  let begun: Awaited<ReturnType<EngineClient["dispatch"]>>;
  try {
    begun = await client.dispatch({
      method: "syncRefreshRootLane",
      options: refresh,
    });
  } catch (error) {
    if (refresh.clearPrincipalPolicyCaches && !isSyncUnavailableError(error)) {
      throw error;
    }
    return false;
  }
  let ended: EngineWasmSyncStatus | "gave-up";
  let before: number;
  try {
    if (
      begun.kind !== "syncStatus" ||
      begun.status.rootRefreshInProgress !== true
    ) {
      return false;
    }
    before = generationOf(begun.status);
    const hasEnded = (status: EngineWasmSyncStatus) =>
      generationOf(status) > before || status.rootRefreshInProgress !== true;
    const watch = watchForStatus(client, hasEnded, timeoutMs, signal);
    try {
      // It may have ended before the watch began. An answer that takes too long
      // must not hold up the caller.
      void readEngineSyncStatus(client).then(
        (now) => (now ? watch.see(now) : watch.giveUp()),
        watch.giveUp,
      );
      ended = await watch.promise;
    } finally {
      watch.stop();
    }
  } catch {
    return false;
  }
  if (ended === "gave-up") {
    return false;
  }
  const clearError = ended.lastLaneErrors?.[POLICY_CACHE_CLEAR_LANE];
  if (refresh.clearPrincipalPolicyCaches && clearError) {
    throw new Error(`[policy_cache_clear] ${clearError}`);
  }
  return generationOf(ended) > before;
}
