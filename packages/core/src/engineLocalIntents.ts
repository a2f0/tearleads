/** The lanes of waiting changes, as the engine's `LocalIntentLane` names them. */
const LOCAL_INTENT_LANES = [
  "container.create",
  "container.move",
  "document.placement",
] as const;

/** Their states, as the engine's `LocalIntentSyncStatus` names them. */
const LOCAL_INTENT_STATUSES = [
  "blocked",
  "denied",
  "pending",
  "synced",
  "unavailable",
] as const;

export type EngineLocalIntentLane = (typeof LOCAL_INTENT_LANES)[number];
export type EngineLocalIntentStatus = (typeof LOCAL_INTENT_STATUSES)[number];

/**
 * Asks for waiting changes: all of them, or those of one lane in one status.
 * The engine refuses a lane without a status. It lists 200 changes unless
 * `limit` asks for more, and never more than 1,000.
 */
export type EngineListLocalIntentsOptions = { readonly limit?: number } & (
  | { readonly lane?: undefined; readonly status?: undefined }
  | {
      readonly lane: EngineLocalIntentLane;
      readonly status: EngineLocalIntentStatus;
    }
);

export function isEngineLocalIntentLane(
  value: unknown,
): value is EngineLocalIntentLane {
  return LOCAL_INTENT_LANES.some((lane) => lane === value);
}

export function isEngineLocalIntentStatus(
  value: unknown,
): value is EngineLocalIntentStatus {
  return LOCAL_INTENT_STATUSES.some((status) => status === value);
}
