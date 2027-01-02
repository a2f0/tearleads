import type { EngineClient } from "@tearleads/client-sdk";

/** The identity's engine, for a request that cannot do without. */
export function requireEngineClient(
  engineClient: EngineClient | null,
): EngineClient {
  return engineClient ?? refuseWithoutEngine();
}

/** Tells the user to wait for the engine. */
export function refuseWithoutEngine(): never {
  throw new Error("The local engine is not ready. Try again in a moment.");
}
