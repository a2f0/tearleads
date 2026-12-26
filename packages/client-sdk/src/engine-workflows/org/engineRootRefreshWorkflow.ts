import type { EngineWasmRefreshRootLaneOptions } from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineWasmSyncStatus } from "../../engine";
import type { EngineRemoteWorkflowOptions } from "../engineRemoteWorkflow";
import { readEngineSyncStatus, watchForStatus } from "../engineStatusWait";

const DEFAULT_ROOT_REFRESH_TIMEOUT_MS = 30_000;

const generationOf = (status: EngineWasmSyncStatus) =>
  status.rootListingConfirmedGeneration ?? 0;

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
  try {
    // What has reached the engine by now is handled first. After the message that
    // the connection is open, the engine lists the roots by itself. If that comes
    // while this refresh runs, they are listed twice.
    await readEngineSyncStatus(client);
    if (signal?.aborted) return false;
    const begun = await client.dispatch({
      method: "syncRefreshRootLane",
      options: refresh,
    });
    if (
      begun.kind !== "syncStatus" ||
      begun.status.rootRefreshInProgress !== true
    ) {
      return false;
    }
    const before = generationOf(begun.status);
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
      const ended = await watch.promise;
      return ended !== "gave-up" && generationOf(ended) > before;
    } finally {
      watch.stop();
    }
  } catch (error) {
    if (refresh.clearPrincipalPolicyCaches) {
      throw error;
    }
    return false;
  }
}
