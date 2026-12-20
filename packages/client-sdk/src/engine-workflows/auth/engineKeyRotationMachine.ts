/** The live connection that a check runs on, as the engine's status gives it. */
export interface KeyRotationConnection {
  /** The organization whose groups the check is about. */
  readonly organizationId: string;
  /** Whether sync has nothing in flight that a check would hold up. */
  readonly quiet: boolean;
  readonly userId: string;
}

/**
 * `skipped` means that local state ruled the check out, at no request, and
 * `interrupted` that the sign-in it ran for ended first.
 */
export type KeyRotationOutcome =
  | "checked"
  | "failed"
  | "interrupted"
  | "skipped";

export interface KeyRotationTiming {
  /** How long a new connection is left to the first sync. */
  readonly afterConnectMs: number;
  /** Between two checks, and the first retry's delay. */
  readonly minIntervalMs: number;
  readonly maxRetryMs: number;
  /** How long a due check waits for sync to become quiet. */
  readonly maxQuietWaitMs: number;
  /** When a finished check is due again without a reason, or null for never. */
  readonly repeatMs: number | null;
}

interface LastCheck {
  readonly at: number;
  /** How many checks have failed in a row. */
  readonly failures: number;
  readonly outcome: KeyRotationOutcome;
}

/** The check under way; the object itself tags its result. */
export interface KeyRotationCheck {
  readonly organizationId: string;
  readonly userId: string;
}

interface KeyRotationProgress {
  readonly connection: KeyRotationConnection | null;
  readonly dueSince: number | null;
  readonly last: LastCheck | null;
  /** Whom the rest belongs to; it outlives a lost connection. */
  readonly owner: KeyRotationCheck | null;
}

export type EngineKeyRotationState =
  /** The first status was asked for, and none has been pushed since. */
  | { readonly status: "reading" }
  | (KeyRotationProgress & { readonly status: "waiting" })
  | (KeyRotationProgress & {
      readonly check: KeyRotationCheck;
      readonly status: "checking";
    })
  | { readonly status: "stopped" };

type LiveState = Extract<
  EngineKeyRotationState,
  { status: "checking" | "waiting" }
>;

export type EngineKeyRotationEvent =
  | {
      readonly connection: KeyRotationConnection | null;
      readonly type: "status-pushed" | "status-read";
    }
  /** Something happened that a check may find work in. */
  | { readonly type: "check-wanted" }
  | {
      readonly check: KeyRotationCheck;
      readonly outcome: KeyRotationOutcome;
      readonly type: "check-finished";
    }
  | { readonly type: "time-passed" }
  | { readonly type: "stopped" };

export const INITIAL_ENGINE_KEY_ROTATION_STATE: EngineKeyRotationState = {
  status: "reading",
};

const NOTHING_DUE: LiveState = {
  connection: null,
  dueSince: null,
  last: null,
  owner: null,
  status: "waiting",
};

/** Makes a check due at `at`, unless it is due sooner. */
function due({ dueSince }: KeyRotationProgress, at: number): number {
  return dueSince === null ? at : Math.min(dueSince, at);
}

function onStatus(
  state: LiveState,
  connection: KeyRotationConnection | null,
  now: number,
  { afterConnectMs }: KeyRotationTiming,
): LiveState {
  if (!connection) {
    return state.connection ? { ...state, connection: null } : state;
  }
  const { organizationId, userId } = connection;
  const own: LiveState =
    state.owner?.userId === userId &&
    state.owner.organizationId === organizationId
      ? state
      : { ...NOTHING_DUE, owner: { organizationId, userId } };
  // A removal elsewhere may have been missed while there was no connection.
  const dueSince = own.connection
    ? own.dueSince
    : due(own, now + afterConnectMs);
  const isKnown =
    dueSince === own.dueSince && own.connection?.quiet === connection.quiet;
  return isKnown ? own : { ...own, connection, dueSince };
}

function onCheckFinished(
  state: LiveState,
  check: KeyRotationCheck,
  outcome: KeyRotationOutcome,
  now: number,
  { repeatMs }: KeyRotationTiming,
): LiveState {
  if (state.status !== "checking" || state.check !== check) return state;
  const { connection, dueSince, last, owner } = state;
  const failed = outcome === "failed";
  const isOpen = failed || outcome === "interrupted";
  const nextDue = isOpen
    ? (dueSince ?? now)
    : repeatMs === null
      ? dueSince
      : due(state, now + repeatMs);
  return {
    connection,
    dueSince: nextDue,
    last: {
      at: now,
      failures: failed ? (last?.failures ?? 0) + 1 : 0,
      outcome,
    },
    owner,
    status: "waiting",
  };
}

function pauseAfter(
  { failures, outcome }: LastCheck,
  { maxRetryMs, minIntervalMs }: KeyRotationTiming,
): number {
  switch (outcome) {
    case "checked":
    // The engine may not have said yet that its user is gone.
    case "interrupted":
      return minIntervalMs;
    case "failed":
      return Math.min(maxRetryMs, minIntervalMs * 2 ** (failures - 1));
    case "skipped":
      return 0;
  }
}

/** When the next check starts, unless something else has to come first. */
export function nextKeyRotationCheckAt(
  state: EngineKeyRotationState,
  timing: KeyRotationTiming,
): number | null {
  if (
    state.status !== "waiting" ||
    !state.connection ||
    state.dueSince === null
  ) {
    return null;
  }
  const { connection, dueSince, last } = state;
  const earliest = last
    ? Math.max(dueSince, last.at + pauseAfter(last, timing))
    : dueSince;
  return earliest + (connection.quiet ? 0 : timing.maxQuietWaitMs);
}

function startNext(
  state: LiveState,
  now: number,
  timing: KeyRotationTiming,
): LiveState {
  const at = nextKeyRotationCheckAt(state, timing);
  if (at === null || at > now || !state.owner) return state;
  return {
    ...state,
    check: { ...state.owner },
    dueSince: null,
    status: "checking",
  };
}

/** Follows one event, without starting the next check. */
function follow(
  state: LiveState,
  event: Exclude<EngineKeyRotationEvent, { type: "stopped" }>,
  now: number,
  timing: KeyRotationTiming,
): LiveState {
  switch (event.type) {
    case "status-pushed":
      return onStatus(state, event.connection, now, timing);
    case "check-wanted":
      return { ...state, dueSince: due(state, now) };
    case "check-finished":
      return onCheckFinished(state, event.check, event.outcome, now, timing);
    case "status-read": // Older than what has been pushed since.
    case "time-passed":
      return state;
  }
}

/**
 * Decides when this install looks for groups of one organization that are still
 * wrapped to a user key from before a device was removed. Checks run
 * one at a time, and a failed one stays due. Events that do not apply leave the
 * state unchanged.
 */
export function transitionEngineKeyRotation(
  state: EngineKeyRotationState,
  event: EngineKeyRotationEvent,
  now: number,
  timing: KeyRotationTiming,
): EngineKeyRotationState {
  if (state.status === "stopped") return state;
  if (event.type === "stopped") return { status: "stopped" };
  if (state.status !== "reading")
    return startNext(follow(state, event, now, timing), now, timing);
  return event.type === "status-read" || event.type === "status-pushed"
    ? startNext(
        onStatus(NOTHING_DUE, event.connection, now, timing),
        now,
        timing,
      )
    : state;
}

/** Whether `check` is the one under way, rather than one overtaken since. */
export function isCheckingKeyRotation(
  state: EngineKeyRotationState,
  check: KeyRotationCheck,
): boolean {
  return state.status === "checking" && state.check === check;
}
