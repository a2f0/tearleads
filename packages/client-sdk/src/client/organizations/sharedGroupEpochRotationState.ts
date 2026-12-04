export interface CompletedRotationRecord {
  readonly at: number;
  readonly cursor: string | null;
}

export type SharedGroupEpochRotationState =
  | {
      readonly lastCompleted: CompletedRotationRecord | null;
      readonly status: "idle";
    }
  | {
      readonly activeCursor: string | null;
      readonly lastCompleted: CompletedRotationRecord | null;
      readonly pendingCursor: string | null;
      readonly rescanRequested: boolean;
      readonly run: symbol;
      readonly status: "running";
      readonly work: Promise<void>;
    };

export type SharedGroupEpochRotationEvent =
  | {
      readonly cursor: string | null;
      readonly run: symbol;
      readonly type: "start";
      readonly work: Promise<void>;
    }
  | { readonly cursor: string | null; readonly type: "coalesce" }
  | {
      readonly completed?: CompletedRotationRecord | undefined;
      readonly nextRun?: symbol | undefined;
      readonly run: symbol;
      readonly type: "finish";
    }
  | { readonly run: symbol; readonly type: "reset" };

export const INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE: SharedGroupEpochRotationState =
  { lastCompleted: null, status: "idle" };

function handleCoalesce(
  state: SharedGroupEpochRotationState,
  cursor: string | null,
): SharedGroupEpochRotationState {
  if (state.status !== "running") return state;
  const pendingCursor = cursor ?? state.pendingCursor;
  if (state.rescanRequested && pendingCursor === state.pendingCursor) {
    return state;
  }
  return { ...state, pendingCursor, rescanRequested: true };
}

function handleFinish(
  state: SharedGroupEpochRotationState,
  event: Extract<SharedGroupEpochRotationEvent, { readonly type: "finish" }>,
): SharedGroupEpochRotationState {
  if (state.status !== "running" || state.run !== event.run) return state;
  const lastCompleted = event.completed ?? state.lastCompleted;
  if (state.rescanRequested && event.nextRun) {
    return {
      activeCursor: state.pendingCursor ?? state.activeCursor,
      lastCompleted,
      pendingCursor: null,
      rescanRequested: false,
      run: event.nextRun,
      status: "running",
      work: state.work,
    };
  }
  return { lastCompleted, status: "idle" };
}

/**
 * Pure state machine for per-organization automatic shared-group epoch
 * rotation. Owns the active worker promise, coalesced rescan cursor, and
 * completion cooldown record so no mutable fields exist outside transitions.
 */
export function transitionSharedGroupEpochRotation(
  state: SharedGroupEpochRotationState,
  event: SharedGroupEpochRotationEvent,
): SharedGroupEpochRotationState {
  switch (event.type) {
    case "start":
      return state.status === "idle"
        ? {
            activeCursor: event.cursor,
            lastCompleted: state.lastCompleted,
            pendingCursor: null,
            rescanRequested: false,
            run: event.run,
            status: "running",
            work: event.work,
          }
        : handleCoalesce(state, event.cursor);
    case "coalesce":
      return handleCoalesce(state, event.cursor);
    case "finish":
      return handleFinish(state, event);
    case "reset":
      return state.status === "running" && state.run === event.run
        ? { lastCompleted: state.lastCompleted, status: "idle" }
        : state;
  }
}

export interface GroupEnvelopeSnapshot {
  readonly envelopes: ReadonlyArray<{
    readonly userId: string;
    readonly userKeyEpoch: number;
  }>;
  readonly groupId: string;
}

export function orderStaleGroupIds(
  staleGroupIds: readonly string[],
  adminGroupId: string,
  memberGroupId: string,
): string[] {
  const unique = [...new Set(staleGroupIds)];
  const ordered: string[] = [];
  if (unique.includes(adminGroupId)) ordered.push(adminGroupId);
  if (unique.includes(memberGroupId)) ordered.push(memberGroupId);
  const custom = unique
    .filter((id) => id !== adminGroupId && id !== memberGroupId)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  return [...ordered, ...custom];
}

export function groupHasStaleMemberEnvelope(
  group: GroupEnvelopeSnapshot,
  memberEpochs: ReadonlyMap<string, number>,
): boolean {
  return group.envelopes.some((envelope) => {
    const currentEpoch = memberEpochs.get(envelope.userId);
    return currentEpoch !== undefined && envelope.userKeyEpoch < currentEpoch;
  });
}
