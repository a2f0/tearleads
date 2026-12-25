export type PairDeviceDirection = "approve" | "pair-this-device";

export type PairDeviceState =
  | { readonly status: "closed" }
  | {
      readonly authorizedIdentity: string;
      readonly direction: "approve";
      readonly status: "open";
    }
  | {
      readonly completing: boolean;
      readonly direction: "pair-this-device";
      readonly startingAuthenticated: boolean;
      readonly startingIdentity: string | null;
      readonly status: "open";
    }
  | {
      readonly deviceId: string;
      readonly pairedIdentity: string;
      readonly status: "paired-this-device";
      readonly switchedFromIdentity: boolean;
      readonly userId: string;
    };

export interface PairDeviceAvailability {
  /** True when the tray app must hide/close (locked, screensaver, identity creation/restoration or backup pending, restore unsettled). */
  readonly blocked: boolean;
  readonly identityTransitionInFlight: boolean;
  readonly isAuthenticated: boolean;
  readonly signingFingerprint: string | null;
}

export type PairDeviceEvent =
  | { readonly type: "close" }
  | ({
      readonly direction?: PairDeviceDirection | undefined;
      readonly type: "open";
    } & PairDeviceAvailability)
  | ({
      readonly direction: PairDeviceDirection;
      readonly type: "switch-direction";
    } & PairDeviceAvailability)
  | { readonly type: "begin-this-device-completion" }
  | { readonly type: "end-this-device-completion" }
  | {
      readonly deviceId: string;
      readonly pairedIdentity: string;
      readonly type: "paired-this-device";
      readonly userId: string;
    }
  | ({ readonly type: "reconcile" } & PairDeviceAvailability);

export const INITIAL_PAIR_DEVICE_STATE: PairDeviceState = {
  status: "closed",
};

export function canApproveOtherDevice(
  availability: PairDeviceAvailability,
): boolean {
  return (
    !availability.blocked &&
    !availability.identityTransitionInFlight &&
    availability.isAuthenticated &&
    availability.signingFingerprint !== null
  );
}

export function canPairThisDevice(
  availability: PairDeviceAvailability,
): boolean {
  return !availability.blocked && !availability.identityTransitionInFlight;
}

function closeIfOpen(state: PairDeviceState): PairDeviceState {
  return state.status === "closed" ? state : INITIAL_PAIR_DEVICE_STATE;
}

/**
 * Reconciles an open pairing dialog against live app availability and active
 * identity state. Returning `state` unchanged when still valid keeps
 * render-time reconciliation idempotent.
 *
 * - Approve mode closes immediately whenever the identity changes, signs out,
 *   locks, enters a transition, starts screensaver, or holds backup confirmation.
 * - Pair-this-device mode closes on hard guards (lock, screensaver, backup) and
 *   on unexpected external identity changes/transitions while idle, while staying
 *   open during its own completion handshake so 2FA prompts and completion finish.
 * - Paired confirmation closes on hard guards or if the user switches away from
 *   the newly paired identity.
 */
export function reconcilePairDeviceState(
  state: PairDeviceState,
  availability: PairDeviceAvailability,
): PairDeviceState {
  if (state.status === "closed") {
    return state;
  }
  if (state.status === "paired-this-device") {
    return !availability.blocked &&
      !availability.identityTransitionInFlight &&
      availability.signingFingerprint === state.pairedIdentity
      ? state
      : INITIAL_PAIR_DEVICE_STATE;
  }
  if (state.direction === "approve") {
    return canApproveOtherDevice(availability) &&
      availability.signingFingerprint === state.authorizedIdentity
      ? state
      : INITIAL_PAIR_DEVICE_STATE;
  }
  if (availability.blocked) {
    return INITIAL_PAIR_DEVICE_STATE;
  }
  if (state.completing) {
    return state;
  }
  if (
    availability.identityTransitionInFlight ||
    availability.signingFingerprint !== state.startingIdentity
  ) {
    return INITIAL_PAIR_DEVICE_STATE;
  }
  return state;
}

function resolveOpenDirection(
  direction: PairDeviceDirection | undefined,
  approveReady: boolean,
  pairSelfReady: boolean,
): PairDeviceDirection | null {
  if (direction === "approve") return approveReady ? "approve" : null;
  if (direction === "pair-this-device") {
    return pairSelfReady ? "pair-this-device" : null;
  }
  if (approveReady) return "approve";
  return pairSelfReady ? "pair-this-device" : null;
}

function openForDirection(
  direction: PairDeviceDirection | undefined,
  availability: PairDeviceAvailability,
): PairDeviceState {
  const approveReady = canApproveOtherDevice(availability);
  const resolved = resolveOpenDirection(
    direction,
    approveReady,
    canPairThisDevice(availability),
  );
  if (resolved === "approve" && availability.signingFingerprint !== null) {
    return {
      authorizedIdentity: availability.signingFingerprint,
      direction: "approve",
      status: "open",
    };
  }
  if (resolved === "pair-this-device") {
    return {
      completing: false,
      direction: "pair-this-device",
      startingAuthenticated: approveReady,
      startingIdentity: availability.signingFingerprint,
      status: "open",
    };
  }
  return INITIAL_PAIR_DEVICE_STATE;
}

function switchPairDeviceDirection(
  state: PairDeviceState,
  direction: PairDeviceDirection,
  availability: PairDeviceAvailability,
): PairDeviceState {
  if (state.status !== "open") {
    return reconcilePairDeviceState(state, availability);
  }
  if (state.direction === "pair-this-device" && state.completing) {
    return state;
  }
  if (state.direction === direction) {
    return reconcilePairDeviceState(state, availability);
  }
  const next = openForDirection(direction, availability);
  return next.status === "open"
    ? next
    : reconcilePairDeviceState(state, availability);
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
      if (state.status !== "closed") {
        return reconcilePairDeviceState(state, event);
      }
      return openForDirection(event.direction, event);
    case "switch-direction":
      return switchPairDeviceDirection(state, event.direction, event);
    case "begin-this-device-completion":
      return state.status === "open" && state.direction === "pair-this-device"
        ? { ...state, completing: true }
        : state;
    case "end-this-device-completion":
      return state.status === "open" && state.direction === "pair-this-device"
        ? { ...state, completing: false }
        : state;
    case "paired-this-device":
      return state.status === "open" && state.direction === "pair-this-device"
        ? {
            deviceId: event.deviceId,
            pairedIdentity: event.pairedIdentity,
            status: "paired-this-device",
            switchedFromIdentity:
              state.startingIdentity !== null &&
              state.startingIdentity !== event.pairedIdentity,
            userId: event.userId,
          }
        : state;
    default:
      return event satisfies never;
  }
}
