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
