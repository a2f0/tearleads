import type { EngineClient, EngineWasmSyncStatus } from "../engine";
import { readStatusWhen } from "./engineStatusWait";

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
  const isSettled = (status: EngineWasmSyncStatus) =>
    status.sessionStanding !== "renewing";
  const status = await readStatusWhen(client, isSettled, waitMs, signal);
  return status === "gave-up" ? "renewing" : status;
}
