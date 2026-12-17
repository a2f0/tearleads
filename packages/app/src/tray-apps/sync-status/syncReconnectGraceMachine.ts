/**
 * Holds off escalating quiet transient sync retries into the visible
 * `reconnecting` tray state until retrying outlasts a short grace window, so
 * brief mobile signal drops and network handoffs stay invisible.
 *
 * - `idle`: sync is healthy, offline, or already showing a real refusal.
 * - `grace`: transient retries started; timer armed for `graceMs`.
 * - `reconnecting`: retries outlasted the grace window; tray surfaces a calm
 *   reconnecting state until retrying stops.
 *
 * Effects run on entering `grace` (arming the delay) and leaving it (clearing
 * the delay).
 */
export type SyncReconnectGraceState =
  | { readonly status: "idle" }
  | { readonly status: "grace" }
  | { readonly status: "reconnecting" };

export type SyncReconnectGraceEvent =
  | { readonly retrying: boolean; readonly type: "retrying-changed" }
  | { readonly type: "grace-elapsed" };

export const IDLE_SYNC_RECONNECT_GRACE: SyncReconnectGraceState = {
  status: "idle",
};

const GRACE_STATE: SyncReconnectGraceState = { status: "grace" };
const RECONNECTING_STATE: SyncReconnectGraceState = { status: "reconnecting" };

/** Whether the tray should show the calm `reconnecting` state. */
export function isSyncReconnecting(state: SyncReconnectGraceState): boolean {
  return state.status === "reconnecting";
}

/**
 * Pure transition; returns the same reference for ignored events.
 *
 * | state \ event | retrying | settled | grace-elapsed |
 * | ------------- | -------- | ------- | ------------- |
 * | idle          | grace    | (same)  | (same)        |
 * | grace         | (same)   | idle    | reconnecting  |
 * | reconnecting  | (same)   | idle    | (same)        |
 */
export function transitionSyncReconnectGrace(
  state: SyncReconnectGraceState,
  event: SyncReconnectGraceEvent,
): SyncReconnectGraceState {
  if (event.type === "grace-elapsed") {
    return state.status === "grace" ? RECONNECTING_STATE : state;
  }
  if (!event.retrying) {
    return state.status === "idle" ? state : IDLE_SYNC_RECONNECT_GRACE;
  }
  return state.status === "idle" ? GRACE_STATE : state;
}
