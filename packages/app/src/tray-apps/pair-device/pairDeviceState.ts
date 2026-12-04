export type PairDeviceState =
  | { readonly status: "closed" }
  | {
      readonly authorizedIdentity: string;
      readonly status: "open";
    };

export interface PairDeviceAvailability {
  readonly available: boolean;
  readonly signingFingerprint: string | null;
}

export type PairDeviceEvent =
  | { readonly type: "close" }
  | ({ readonly type: "open" } & PairDeviceAvailability)
  | ({ readonly type: "reconcile" } & PairDeviceAvailability);

export const INITIAL_PAIR_DEVICE_STATE: PairDeviceState = {
  status: "closed",
};

function closeIfOpen(state: PairDeviceState): PairDeviceState {
  return state.status === "closed" ? state : INITIAL_PAIR_DEVICE_STATE;
}

function activeIdentity({
  available,
  signingFingerprint,
}: PairDeviceAvailability): string | null {
  return available ? signingFingerprint : null;
}

/**
 * Revokes an open pairing dialog whenever the tray app becomes unavailable
 * (signed out, keyring locked, transition in flight, screensaver active, or
 * onboarding backup pending) or the active identity changes. Returning `state`
 * unchanged when already closed or still valid keeps render-time
 * reconciliation idempotent.
 */
export function reconcilePairDeviceState(
  state: PairDeviceState,
  availability: PairDeviceAvailability,
): PairDeviceState {
  if (state.status === "closed") {
    return state;
  }
  const identity = activeIdentity(availability);
  return identity === state.authorizedIdentity
    ? state
    : INITIAL_PAIR_DEVICE_STATE;
}

function openPairDeviceState(
  state: PairDeviceState,
  availability: PairDeviceAvailability,
): PairDeviceState {
  const identity = activeIdentity(availability);
  if (identity === null) {
    return closeIfOpen(state);
  }
  if (state.status !== "closed") {
    return reconcilePairDeviceState(state, availability);
  }
  return { authorizedIdentity: identity, status: "open" };
}

export function transitionPairDeviceState(
  state: PairDeviceState,
  event: PairDeviceEvent,
): PairDeviceState {
  switch (event.type) {
    case "close":
      return closeIfOpen(state);
    case "reconcile":
      return reconcilePairDeviceState(state, event);
    case "open":
      return openPairDeviceState(state, event);
    default:
      return event satisfies never;
  }
}
