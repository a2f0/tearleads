export type SharedGroupEpochRotationState =
  | { readonly status: "idle" }
  | {
      readonly rescanRequested: boolean;
      readonly run: symbol;
      readonly status: "scanning";
    }
  | {
      readonly remainingGroupIds: readonly string[];
      readonly rescanRequested: boolean;
      readonly rotatedGroupIds: readonly string[];
      readonly run: symbol;
      readonly status: "rotating";
    };

export type SharedGroupEpochRotationEvent =
  | { readonly run: symbol; readonly type: "request" }
  | {
      readonly groupIds: readonly string[];
      readonly run: symbol;
      readonly type: "scan_complete";
    }
  | {
      readonly groupId: string;
      readonly run: symbol;
      readonly type: "group_rotated";
    }
  | {
      readonly nextRun?: symbol | undefined;
      readonly run: symbol;
      readonly type: "finish";
    }
  | { readonly type: "reset" };

export const INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE: SharedGroupEpochRotationState =
  { status: "idle" };

function handleRequest(
  state: SharedGroupEpochRotationState,
  run: symbol,
): SharedGroupEpochRotationState {
  if (state.status === "idle") {
    return { rescanRequested: false, run, status: "scanning" };
  }
  return state.rescanRequested ? state : { ...state, rescanRequested: true };
}

function handleScanComplete(
  state: SharedGroupEpochRotationState,
  run: symbol,
  groupIds: readonly string[],
): SharedGroupEpochRotationState {
  if (state.status !== "scanning" || state.run !== run) return state;
  if (groupIds.length === 0) {
    return state.rescanRequested
      ? state
      : INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE;
  }
  return {
    remainingGroupIds: [...groupIds],
    rescanRequested: state.rescanRequested,
    rotatedGroupIds: [],
    run,
    status: "rotating",
  };
}

function handleGroupRotated(
  state: SharedGroupEpochRotationState,
  run: symbol,
  groupId: string,
): SharedGroupEpochRotationState {
  if (state.status !== "rotating" || state.run !== run) return state;
  return {
    ...state,
    remainingGroupIds: state.remainingGroupIds.filter((id) => id !== groupId),
    rotatedGroupIds: [...state.rotatedGroupIds, groupId],
  };
}

function handleFinish(
  state: SharedGroupEpochRotationState,
  run: symbol,
  nextRun: symbol | undefined,
): SharedGroupEpochRotationState {
  if (state.status === "idle" || state.run !== run) return state;
  return state.rescanRequested && nextRun
    ? { rescanRequested: false, run: nextRun, status: "scanning" }
    : INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE;
}

/**
 * Pure transition function for per-organization automatic shared-group epoch
 * rotation. Concurrent triggers while a scan or rotation pass is active are
 * coalesced into a single `rescanRequested` flag so an organization never runs
 * overlapping rotation passes.
 */
export function transitionSharedGroupEpochRotation(
  state: SharedGroupEpochRotationState,
  event: SharedGroupEpochRotationEvent,
): SharedGroupEpochRotationState {
  switch (event.type) {
    case "reset":
      return INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE;
    case "request":
      return handleRequest(state, event.run);
    case "scan_complete":
      return handleScanComplete(state, event.run, event.groupIds);
    case "group_rotated":
      return handleGroupRotated(state, event.run, event.groupId);
    case "finish":
      return handleFinish(state, event.run, event.nextRun);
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
