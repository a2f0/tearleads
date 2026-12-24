import type { EngineFailedTry } from "@tearleads/core/engine-wasm";

/**
 * When a write was last tried, and how a try ended that is simply repeated. That
 * is no refusal, so it must not reach `lastError`, which marks the item as failed
 * and offers to give up a move.
 */
export function lastTryFields(
  refusedAt: string | null,
  lastTry: EngineFailedTry | null,
): { lastAttemptedAt: string | null; lastTryError: string | null } {
  return {
    lastAttemptedAt: lastTry?.failedAt ?? refusedAt,
    lastTryError: lastTry?.error ?? null,
  };
}
