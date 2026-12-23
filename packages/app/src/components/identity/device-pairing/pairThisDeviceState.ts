import type {
  RootPublicIdentity,
  SessionTwoFactorCode,
  StartedDevicePairing,
  TwoFactorLoginErrorCode,
} from "@tearleads/client-sdk";

export type PairThisDeviceCopyStatus =
  | { readonly status: "idle" }
  | { readonly request: symbol; readonly status: "copied" }
  | { readonly message: string; readonly status: "failed" };

const COPY_IDLE: PairThisDeviceCopyStatus = { status: "idle" };

type PairThisDeviceStep =
  | { readonly request: symbol; readonly status: "starting" }
  /** The server knows this install's device, so it signs in instead. */
  | { readonly status: "still-registered" }
  | {
      readonly copyStatus: PairThisDeviceCopyStatus;
      readonly pairing: StartedDevicePairing;
      readonly status: "awaiting-approval";
    }
  | {
      readonly pairing: StartedDevicePairing;
      readonly rootIdentity?: RootPublicIdentity | undefined;
      readonly signingFingerprint: string;
      readonly status: "confirming-approval";
      readonly userId: string;
    }
  | {
      readonly message: string;
      readonly pairing: StartedDevicePairing;
      readonly prompt: TwoFactorLoginErrorCode;
      readonly rootIdentity?: RootPublicIdentity | undefined;
      readonly signingFingerprint: string;
      readonly status: "awaiting-two-factor";
    }
  | {
      readonly pairing: StartedDevicePairing;
      readonly request: symbol;
      readonly rootIdentity?: RootPublicIdentity | undefined;
      readonly signingFingerprint: string;
      readonly status: "completing";
      readonly twoFactor?: SessionTwoFactorCode | undefined;
    }
  | { readonly status: "paired" }
  | { readonly message: string; readonly status: "expired" }
  | {
      readonly message: string;
      readonly pairingId?: string | null | undefined;
      readonly status: "error";
    };

export type PairThisDeviceState = PairThisDeviceStep & {
  /** Pairs with whatever account approves, though this install has its own. */
  readonly anyAccount?: boolean | undefined;
};

export type PairThisDeviceEvent =
  | {
      readonly anyAccount?: boolean | undefined;
      readonly request: symbol;
      readonly type: "start";
    }
  | { readonly request: symbol; readonly type: "still-registered" }
  | {
      readonly pairing: StartedDevicePairing;
      readonly request: symbol;
      readonly type: "started";
    }
  | {
      readonly message: string;
      readonly request: symbol;
      readonly type: "start-failed";
    }
  | {
      readonly pairingId: string;
      readonly request: symbol;
      readonly type: "copied";
    }
  | {
      readonly message: string;
      readonly pairingId: string;
      readonly type: "copy-failed";
    }
  | {
      readonly pairingId: string;
      readonly request: symbol;
      readonly type: "copy-reset";
    }
  | {
      readonly pairingId: string;
      readonly rootIdentity?: RootPublicIdentity | undefined;
      readonly signingFingerprint: string;
      readonly type: "approved";
      readonly userId: string;
    }
  | { readonly request: symbol; readonly type: "confirm-approval" }
  | {
      readonly message: string;
      readonly pairingId: string;
      readonly type: "poll-failed";
    }
  | {
      readonly message: string;
      readonly pairingId: string;
      readonly type: "expired";
    }
  | {
      readonly message: string;
      readonly prompt: TwoFactorLoginErrorCode;
      readonly request: symbol;
      readonly type: "two-factor-required";
    }
  | {
      readonly request: symbol;
      readonly twoFactor: SessionTwoFactorCode;
      readonly type: "submit-two-factor";
    }
  | { readonly request: symbol; readonly type: "paired" }
  | {
      readonly message: string;
      readonly request: symbol;
      readonly type: "complete-failed";
    };

export function createInitialPairThisDeviceState(
  request: symbol,
): PairThisDeviceState {
  return { request, status: "starting" };
}

function isMatchingAwaiting(
  state: PairThisDeviceState,
  pairingId: string,
): state is Extract<
  PairThisDeviceState,
  { readonly status: "awaiting-approval" }
> {
  return (
    state.status === "awaiting-approval" &&
    state.pairing.pairingId === pairingId
  );
}

function isMatchingRequest(
  state: PairThisDeviceState,
  status: "starting" | "completing",
  request: symbol,
): boolean {
  return state.status === status && state.request === request;
}

function optionalRootIdentity(
  state: Extract<
    PairThisDeviceState,
    {
      readonly status:
        | "confirming-approval"
        | "completing"
        | "awaiting-two-factor";
    }
  >,
) {
  return state.rootIdentity ? { rootIdentity: state.rootIdentity } : {};
}

function transitionCompletionResult(
  state: PairThisDeviceState,
  event: Extract<
    PairThisDeviceEvent,
    { readonly type: "two-factor-required" | "paired" | "complete-failed" }
  >,
): PairThisDeviceState {
  if (!isMatchingRequest(state, "completing", event.request)) {
    return state;
  }
  if (state.status !== "completing") {
    return state;
  }
  switch (event.type) {
    case "two-factor-required":
      return {
        message: event.message,
        pairing: state.pairing,
        prompt: event.prompt,
        ...optionalRootIdentity(state),
        signingFingerprint: state.signingFingerprint,
        status: "awaiting-two-factor",
      };
    case "paired":
      return { status: "paired" };
    case "complete-failed":
      return {
        message: event.message,
        pairingId: state.pairing.pairingId,
        status: "error",
      };
  }
}

function transitionCompletionEvent(
  state: PairThisDeviceState,
  event: Extract<
    PairThisDeviceEvent,
    {
      readonly type:
        | "confirm-approval"
        | "two-factor-required"
        | "submit-two-factor"
        | "paired"
        | "complete-failed";
    }
  >,
): PairThisDeviceState {
  if (event.type === "confirm-approval") {
    return state.status === "confirming-approval"
      ? {
          pairing: state.pairing,
          request: event.request,
          ...optionalRootIdentity(state),
          signingFingerprint: state.signingFingerprint,
          status: "completing",
        }
      : state;
  }
  if (event.type === "submit-two-factor") {
    return state.status === "awaiting-two-factor"
      ? {
          pairing: state.pairing,
          request: event.request,
          ...optionalRootIdentity(state),
          signingFingerprint: state.signingFingerprint,
          status: "completing",
          twoFactor: event.twoFactor,
        }
      : state;
  }
  return transitionCompletionResult(state, event);
}

function transitionAwaitingEvent(
  state: PairThisDeviceState,
  event: Extract<
    PairThisDeviceEvent,
    {
      readonly type:
        | "copied"
        | "copy-failed"
        | "copy-reset"
        | "approved"
        | "poll-failed"
        | "expired";
    }
  >,
): PairThisDeviceState {
  if (!isMatchingAwaiting(state, event.pairingId)) return state;
  switch (event.type) {
    case "copied":
      return {
        ...state,
        copyStatus: { request: event.request, status: "copied" },
      };
    case "copy-failed":
      return {
        ...state,
        copyStatus: { message: event.message, status: "failed" },
      };
    case "copy-reset":
      return state.copyStatus.status === "copied" &&
        state.copyStatus.request === event.request
        ? { ...state, copyStatus: COPY_IDLE }
        : state;
    case "approved":
      return {
        pairing: state.pairing,
        ...(event.rootIdentity ? { rootIdentity: event.rootIdentity } : {}),
        signingFingerprint: event.signingFingerprint,
        status: "confirming-approval",
        userId: event.userId,
      };
    case "poll-failed":
      return {
        message: event.message,
        pairingId: event.pairingId,
        status: "error",
      };
    case "expired":
      return { message: event.message, status: "expired" };
  }
}

function transitionStep(
  state: PairThisDeviceState,
  event: PairThisDeviceEvent,
): PairThisDeviceState {
  switch (event.type) {
    case "start":
      return {
        ...(event.anyAccount ? { anyAccount: true } : {}),
        request: event.request,
        status: "starting",
      };
    case "still-registered":
      return isMatchingRequest(state, "starting", event.request)
        ? { status: "still-registered" }
        : state;
    case "started":
      return isMatchingRequest(state, "starting", event.request)
        ? {
            copyStatus: COPY_IDLE,
            pairing: event.pairing,
            status: "awaiting-approval",
          }
        : state;
    case "start-failed":
      return isMatchingRequest(state, "starting", event.request)
        ? { message: event.message, status: "error" }
        : state;
    case "copied":
    case "copy-failed":
    case "copy-reset":
    case "approved":
    case "poll-failed":
    case "expired":
      return transitionAwaitingEvent(state, event);
    case "confirm-approval":
    case "two-factor-required":
    case "submit-two-factor":
    case "paired":
    case "complete-failed":
      return transitionCompletionEvent(state, event);
  }
}

/** The choice of another account holds for the whole pairing, also for a new code. */
export function transitionPairThisDevice(
  state: PairThisDeviceState,
  event: PairThisDeviceEvent,
): PairThisDeviceState {
  const next = transitionStep(state, event);
  return state.anyAccount && next !== state
    ? { ...next, anyAccount: true }
    : next;
}
