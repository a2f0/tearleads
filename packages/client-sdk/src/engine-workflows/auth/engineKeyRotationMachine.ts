/** An organization whose groups may still be wrapped to an old user key. */
export interface KeyRotationTarget {
  readonly kind: "personal" | "shared";
  readonly organizationId: string;
}

/** The live connection that checks run on, as the engine's status gives it. */
export interface KeyRotationConnection {
  readonly membershipsRevision: string | null;
  /** Whether sync has nothing in flight that a check would hold up. */
  readonly quiet: boolean;
  readonly targets: ReadonlyArray<KeyRotationTarget>;
  readonly userId: string;
}

/**
 * Why a check is due. A connection may have missed a removed device. Nothing
 * announces a removal to an organization's admins, so a change to the
 * organization's feed only serves as an occasion to look again.
 */
export type KeyRotationReason = "connection" | "feed";

/** `skipped` means that local state ruled a check out, at no request. */
export type KeyRotationOutcome = "checked" | "failed" | "skipped";

export interface KeyRotationTiming {
  /** Between the checks of one organization, and the first retry's delay. */
  readonly minIntervalMs: number;
  /** Between a check and one that only the feed asked for. */
  readonly feedIntervalMs: number;
  readonly maxRetryMs: number;
  /** How long a due check waits for sync to become quiet. */
  readonly maxQuietWaitMs: number;
}

interface DueCheck {
  readonly reason: KeyRotationReason;
  readonly since: number;
}

interface LastCheck {
  readonly at: number;
  readonly failures: number;
  readonly outcome: KeyRotationOutcome;
}

interface KeyRotationProgress {
  readonly connection: KeyRotationConnection | null;
  readonly due: ReadonlyMap<string, DueCheck>;
  readonly last: ReadonlyMap<string, LastCheck>;
  /** Whom `due` and `last` belong to; they outlive a lost connection. */
  readonly userId: string | null;
}

/** The check under way; the object itself tags its result. */
export interface KeyRotationCheck {
  readonly reason: KeyRotationReason;
  readonly target: KeyRotationTarget;
  readonly userId: string;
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
  | { readonly type: "feed-changed" }
  /** A removal here could not rotate the personal organization. */
  | { readonly type: "removal-unfinished" }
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
  due: new Map(),
  last: new Map(),
  status: "waiting",
  userId: null,
};

function withDue(
  state: LiveState,
  targets: ReadonlyArray<KeyRotationTarget>,
  reason: KeyRotationReason,
  now: number,
): LiveState {
  const due = new Map(state.due);
  for (const { organizationId } of targets) {
    const known = due.get(organizationId);
    if (known && (known.reason === reason || reason === "feed")) continue;
    due.set(organizationId, { reason, since: known?.since ?? now });
  }
  return due.size === state.due.size &&
    [...due].every(([id, check]) => state.due.get(id) === check)
    ? state
    : { ...state, due };
}

/** What a status asks for: all on a new connection, else what its list added. */
function targetsAskedFor(
  previous: KeyRotationConnection | null,
  next: KeyRotationConnection,
): ReadonlyArray<KeyRotationTarget> {
  if (!previous) return next.targets;
  const known = new Set(
    previous.targets.map((target) => target.organizationId),
  );
  const listChanged =
    next.membershipsRevision !== null &&
    next.membershipsRevision !== previous.membershipsRevision;
  return next.targets.filter(
    (target) =>
      !known.has(target.organizationId) ||
      (listChanged && target.kind === "shared"),
  );
}

function onStatus(
  state: LiveState,
  connection: KeyRotationConnection | null,
  now: number,
): LiveState {
  if (!connection) {
    return state.connection ? { ...state, connection: null } : state;
  }
  const own =
    state.userId === connection.userId
      ? state
      : { ...NOTHING_DUE, userId: connection.userId };
  return withDue(
    { ...own, connection },
    targetsAskedFor(own.connection, connection),
    "connection",
    now,
  );
}

function onCheckFinished(
  state: LiveState,
  check: KeyRotationCheck,
  outcome: KeyRotationOutcome,
  now: number,
): LiveState {
  if (state.status !== "checking" || state.check !== check) return state;
  const { organizationId } = check.target;
  const { connection, due, userId } = state;
  const failures =
    outcome === "failed"
      ? (state.last.get(organizationId)?.failures ?? 0) + 1
      : 0;
  const last = new Map(state.last).set(organizationId, {
    at: now,
    failures,
    outcome,
  });
  const waiting: LiveState = {
    connection,
    due,
    last,
    status: "waiting",
    userId,
  };
  return outcome === "failed"
    ? withDue(waiting, [check.target], "connection", now)
    : waiting;
}

function pauseAfter(
  last: LastCheck,
  { reason }: DueCheck,
  { feedIntervalMs, maxRetryMs, minIntervalMs }: KeyRotationTiming,
): number {
  switch (last.outcome) {
    case "checked":
      return reason === "feed" ? feedIntervalMs : minIntervalMs;
    case "failed":
      return Math.min(maxRetryMs, minIntervalMs * 2 ** (last.failures - 1));
    case "skipped":
      // It cost only local reads, which a busy feed would still repeat.
      return reason === "feed" ? minIntervalMs : 0;
  }
}

/** The earliest time at which a due check may run. */
function startsAt(
  state: LiveState,
  organizationId: string,
  check: DueCheck,
  timing: KeyRotationTiming,
): number {
  const last = state.last.get(organizationId);
  if (!last) return check.since;
  return Math.max(check.since, last.at + pauseAfter(last, check, timing));
}

interface NextCheck {
  readonly at: number;
  readonly reason: KeyRotationReason;
  readonly target: KeyRotationTarget;
}

/** The next check and when it starts, unless something else has to come first. */
export function nextKeyRotationCheck(
  state: EngineKeyRotationState,
  timing: KeyRotationTiming,
): NextCheck | null {
  if (state.status !== "waiting" || !state.connection) return null;
  const { quiet, targets } = state.connection;
  let next: NextCheck | null = null;
  for (const target of targets) {
    const check = state.due.get(target.organizationId);
    if (!check) continue;
    const at =
      startsAt(state, target.organizationId, check, timing) +
      (quiet ? 0 : timing.maxQuietWaitMs);
    if (!next || at < next.at) next = { at, reason: check.reason, target };
  }
  return next;
}

function startNext(
  state: LiveState,
  now: number,
  timing: KeyRotationTiming,
): LiveState {
  const next = nextKeyRotationCheck(state, timing);
  if (!next || next.at > now || !state.userId) return state;
  const due = new Map(state.due);
  due.delete(next.target.organizationId);
  return {
    ...state,
    check: { reason: next.reason, target: next.target, userId: state.userId },
    due,
    status: "checking",
  };
}

/** Follows one event, without starting the next check. */
function follow(
  state: LiveState,
  event: Exclude<EngineKeyRotationEvent, { type: "stopped" }>,
  now: number,
): LiveState {
  const targetsOf = (kind: KeyRotationTarget["kind"]) =>
    state.connection?.targets.filter((target) => target.kind === kind) ?? [];
  switch (event.type) {
    case "status-pushed":
      return onStatus(state, event.connection, now);
    case "status-read":
      // Older than what has been pushed since.
      return state;
    case "feed-changed":
      return withDue(state, targetsOf("shared"), "feed", now);
    case "removal-unfinished":
      return withDue(state, targetsOf("personal"), "connection", now);
    case "check-finished":
      return onCheckFinished(state, event.check, event.outcome, now);
    case "time-passed":
      return state;
  }
}

/**
 * Decides when this install looks for groups that are still wrapped to a user
 * key from before a device was removed. Checks run one at a time, and a failed
 * one stays due. Events that do not apply leave the state unchanged.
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
    return startNext(follow(state, event, now), now, timing);
  return event.type === "status-read" || event.type === "status-pushed"
    ? startNext(onStatus(NOTHING_DUE, event.connection, now), now, timing)
    : state;
}

/** Whether `check` is the one under way, rather than one overtaken since. */
export function isCheckingKeyRotation(
  state: EngineKeyRotationState,
  check: KeyRotationCheck,
): boolean {
  return state.status === "checking" && state.check === check;
}
