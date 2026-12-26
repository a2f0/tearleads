import type { LocalSyncNotice, RecoveryFolder } from "@tearleads/client-sdk";

function assertNever(value: never): never {
  throw new Error(`Unhandled recovery folders event: ${JSON.stringify(value)}`);
}

export interface IdleRecoveryDiscardState {
  readonly status: "idle";
}

export interface ConfirmingRecoveryDiscardState {
  readonly folder: RecoveryFolder;
  readonly status: "confirming";
}

export interface DiscardingRecoveryDiscardState {
  readonly folder: RecoveryFolder;
  readonly requestId: number;
  readonly status: "discarding";
}

export type RecoveryDiscardState =
  | IdleRecoveryDiscardState
  | ConfirmingRecoveryDiscardState
  | DiscardingRecoveryDiscardState;

export type RecoveryDiscardEvent =
  | { readonly type: "open"; readonly folder: RecoveryFolder }
  | { readonly type: "cancel" }
  | { readonly type: "start"; readonly requestId: number }
  | { readonly type: "succeed"; readonly requestId: number }
  | { readonly type: "fail"; readonly requestId: number }
  | { readonly type: "reset" };

export const INITIAL_RECOVERY_DISCARD_STATE: RecoveryDiscardState = {
  status: "idle",
};

export const isCurrentDiscardRequest = (
  state: RecoveryDiscardState,
  requestId: number,
): state is Extract<RecoveryDiscardState, { readonly status: "discarding" }> =>
  state.status === "discarding" && state.requestId === requestId;

export function transitionRecoveryDiscard(
  state: RecoveryDiscardState,
  event: RecoveryDiscardEvent,
): RecoveryDiscardState {
  switch (event.type) {
    case "open":
      if (state.status === "discarding") {
        return state;
      }
      return { folder: event.folder, status: "confirming" };
    case "cancel":
      return state.status === "confirming"
        ? INITIAL_RECOVERY_DISCARD_STATE
        : state;
    case "start":
      if (state.status !== "confirming") {
        return state;
      }
      return {
        folder: state.folder,
        requestId: event.requestId,
        status: "discarding",
      };
    case "succeed":
      return isCurrentDiscardRequest(state, event.requestId)
        ? INITIAL_RECOVERY_DISCARD_STATE
        : state;
    case "fail":
      return isCurrentDiscardRequest(state, event.requestId)
        ? { folder: state.folder, status: "confirming" }
        : state;
    case "reset":
      return INITIAL_RECOVERY_DISCARD_STATE;
    default:
      return assertNever(event);
  }
}

export interface RecoverySnapshotData {
  readonly folders: ReadonlyArray<RecoveryFolder>;
  readonly notices: ReadonlyArray<LocalSyncNotice>;
  readonly pendingMoveIds: ReadonlySet<string>;
}

export type RecoverySnapshotState =
  | ({
      readonly status: "idle";
      readonly loadError: null;
    } & RecoverySnapshotData)
  | ({
      readonly status: "loading";
      readonly requestId: number;
      readonly loadError: string | null;
    } & RecoverySnapshotData)
  | ({
      readonly status: "ready";
      readonly loadError: null;
    } & RecoverySnapshotData)
  | ({
      readonly status: "failed";
      readonly loadError: string;
    } & RecoverySnapshotData);

export type RecoverySnapshotEvent =
  | { readonly type: "reset" }
  | { readonly type: "start"; readonly requestId: number }
  | {
      readonly type: "complete";
      readonly requestId: number;
      readonly folders?: ReadonlyArray<RecoveryFolder> | undefined;
      readonly notices?: ReadonlyArray<LocalSyncNotice> | undefined;
      readonly pendingMoveIds?: ReadonlySet<string> | undefined;
      readonly loadError: string | null;
    }
  | { readonly type: "remove-folder"; readonly containerId: string }
  | { readonly type: "remove-notice"; readonly noticeId: string };

const EMPTY_PENDING_MOVE_IDS: ReadonlySet<string> = new Set();

export const INITIAL_RECOVERY_SNAPSHOT_STATE: RecoverySnapshotState = {
  folders: [],
  loadError: null,
  notices: [],
  pendingMoveIds: EMPTY_PENDING_MOVE_IDS,
  status: "idle",
};

export function transitionRecoverySnapshot(
  state: RecoverySnapshotState,
  event: RecoverySnapshotEvent,
): RecoverySnapshotState {
  switch (event.type) {
    case "reset":
      return INITIAL_RECOVERY_SNAPSHOT_STATE;
    case "start":
      return {
        folders: state.folders,
        loadError: state.loadError,
        notices: state.notices,
        pendingMoveIds: state.pendingMoveIds,
        requestId: event.requestId,
        status: "loading",
      };
    case "complete": {
      if (state.status !== "loading" || state.requestId !== event.requestId) {
        return state;
      }
      const folders = event.folders ?? state.folders;
      const notices = event.notices ?? state.notices;
      const pendingMoveIds = event.pendingMoveIds ?? state.pendingMoveIds;
      if (event.loadError !== null) {
        return {
          folders,
          loadError: event.loadError,
          notices,
          pendingMoveIds,
          status: "failed",
        };
      }
      return {
        folders,
        loadError: null,
        notices,
        pendingMoveIds,
        status: "ready",
      };
    }
    case "remove-folder":
      return {
        ...state,
        folders: state.folders.filter(
          (row) => row.containerId !== event.containerId,
        ),
      };
    case "remove-notice":
      return {
        ...state,
        notices: state.notices.filter((row) => row.id !== event.noticeId),
      };
    default:
      return assertNever(event);
  }
}
