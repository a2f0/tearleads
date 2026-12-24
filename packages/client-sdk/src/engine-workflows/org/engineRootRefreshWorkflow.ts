import type { EngineWasmRefreshRootLaneOptions } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../../engine";
import type { EngineRemoteWorkflowOptions } from "../engineRemoteWorkflow";
import { readStatusWhen } from "../engineStatusWait";

const DEFAULT_ROOT_REFRESH_TIMEOUT_MS = 30_000;

/**
 * Has the engine list the roots again. Returns whether the server has confirmed
 * the listing before `timeoutMs` passed or `signal` aborted.
 *
 * The engine answers once the refresh has begun, so the listing that its answer
 * shows is the one from before. A refresh that is asked for meanwhile takes this
 * one over, and its listing counts for both.
 */
export async function runEngineRefreshRootLane(
  client: EngineClient,
  options: EngineWasmRefreshRootLaneOptions & EngineRemoteWorkflowOptions = {},
): Promise<boolean> {
  const {
    signal,
    timeoutMs = DEFAULT_ROOT_REFRESH_TIMEOUT_MS,
    ...refresh
  } = options;
  if (signal?.aborted) return false;
  try {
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
    const before = begun.status.rootListingConfirmedGeneration ?? 0;
    const isConfirmed = (status: typeof begun.status) =>
      (status.rootListingConfirmedGeneration ?? 0) > before;
    const ended = await readStatusWhen(
      client,
      (status) => isConfirmed(status) || status.rootRefreshInProgress !== true,
      timeoutMs,
      signal,
    );
    return ended !== null && ended !== "gave-up" && isConfirmed(ended);
  } catch {
    return false;
  }
}
