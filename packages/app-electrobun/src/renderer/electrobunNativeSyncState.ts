export type ElectrobunNativeSyncState =
  | { readonly status: "starting" }
  | {
      readonly abortController: AbortController;
      readonly epoch: number;
      readonly status: "polling";
    }
  | { readonly status: "closed" };

export type ElectrobunNativeSyncEvent =
  | {
      readonly abortController: AbortController;
      readonly epoch: number;
      readonly type: "enabled";
    }
  | { readonly type: "close" }
  | { readonly type: "server-closed" };

export interface ElectrobunNativeSyncTransition {
  readonly abortToCancel: AbortController | null;
  readonly state: ElectrobunNativeSyncState;
}

export const INITIAL_ELECTROBUN_NATIVE_SYNC_STATE: ElectrobunNativeSyncState = {
  status: "starting",
};

/**
 * Explicit lifecycle state machine for the Electrobun renderer's native sync
 * push-event long-poll pump. Once `closed`, the pump never starts or restarts.
 */
export function transitionElectrobunNativeSyncState(
  state: ElectrobunNativeSyncState,
  event: ElectrobunNativeSyncEvent,
): ElectrobunNativeSyncTransition {
  switch (event.type) {
    case "enabled":
      if (state.status !== "starting") {
        return { abortToCancel: event.abortController, state };
      }
      return {
        abortToCancel: null,
        state: {
          abortController: event.abortController,
          epoch: event.epoch,
          status: "polling",
        },
      };
    case "close":
    case "server-closed":
      return {
        abortToCancel:
          state.status === "polling" ? state.abortController : null,
        state: { status: "closed" },
      };
  }
}

export type ElectrobunNativeEngineClientStatus =
  "active" | "closing" | "hidden" | "opening" | "server-closed";

export interface ElectrobunNativeEngineClientState {
  readonly status: ElectrobunNativeEngineClientStatus;
}

export interface ElectrobunNativeEngineClientEvent {
  readonly type: "close" | "opened" | "pagehide" | "server-closed";
}

export interface ElectrobunNativeEngineClientTransition {
  readonly shouldCloseHandle: boolean;
  readonly shouldReload: boolean;
  readonly shouldRemovePageHide: boolean;
  readonly state: ElectrobunNativeEngineClientState;
}

export const INITIAL_ELECTROBUN_NATIVE_ENGINE_CLIENT_STATE: ElectrobunNativeEngineClientState =
  { status: "opening" };

const NO_OP_CLIENT_EFFECTS = {
  shouldCloseHandle: false,
  shouldReload: false,
  shouldRemovePageHide: false,
} as const;

/**
 * Explicit lifecycle state machine for one renderer
 * `createElectrobunNativeEngineClient` session, guaranteeing every teardown
 * path (explicit close, `pagehide`, or unexpected server closure) releases the
 * main-process engine handle once and never reloads on intentional close.
 */
export function transitionElectrobunNativeEngineClientState(
  state: ElectrobunNativeEngineClientState,
  event: ElectrobunNativeEngineClientEvent,
): ElectrobunNativeEngineClientTransition {
  if (
    state.status === "closing" ||
    state.status === "hidden" ||
    state.status === "server-closed"
  ) {
    return { ...NO_OP_CLIENT_EFFECTS, state };
  }
  switch (event.type) {
    case "opened":
      return {
        ...NO_OP_CLIENT_EFFECTS,
        state: { status: "active" },
      };
    case "close":
      return {
        shouldCloseHandle: true,
        shouldReload: false,
        shouldRemovePageHide: true,
        state: { status: "closing" },
      };
    case "pagehide":
      return {
        shouldCloseHandle: true,
        shouldReload: false,
        shouldRemovePageHide: true,
        state: { status: "hidden" },
      };
    case "server-closed":
      return {
        shouldCloseHandle: true,
        shouldReload: true,
        shouldRemovePageHide: true,
        state: { status: "server-closed" },
      };
  }
}
