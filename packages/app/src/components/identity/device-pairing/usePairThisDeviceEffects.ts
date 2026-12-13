import type {
  EngineClient,
  FinishDevicePairingOutcome,
  SessionTwoFactorCode,
} from "@tearleads/client-sdk";
import {
  type Dispatch,
  type MutableRefObject,
  useCallback,
  useEffect,
  useRef,
} from "react";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
import {
  cancelEngineDevicePairing,
  pollEngineDevicePairing,
  startEngineDevicePairing,
} from "../../../providers/engine/enginePairingAndDevices";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useDetectDeviceDescriptor } from "../../../providers/host/useDetectDeviceDescriptor";
import type { CompleteDevicePairingOptions } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type {
  PairThisDeviceEvent,
  PairThisDeviceState,
} from "./pairThisDeviceState";

const POLL_INTERVAL_MS = 2_000;
const COPY_RESET_MS = 2_000;

export interface PairedDeviceResult {
  readonly deviceId: string;
  readonly signingFingerprint: string;
  readonly userId: string;
}

export type CompletePairingFn = (
  pairingId: string,
  signingFingerprint: string,
  options?: CompleteDevicePairingOptions,
) => Promise<FinishDevicePairingOutcome>;

type StartPairingOutcome = Awaited<
  ReturnType<ReturnType<typeof useTearleads>["devices"]["startPairing"]>
>;

function dispatchStartOutcome(
  outcome: StartPairingOutcome,
  request: symbol,
  dispatch: Dispatch<PairThisDeviceEvent>,
) {
  if (outcome.status === "started") {
    dispatch({ pairing: outcome.pairing, request, type: "started" });
    return;
  }
  dispatch({
    message: `Could not start device pairing: ${outcome.reason}`,
    request,
    type: "start-failed",
  });
}

async function startOrCancelPairing(input: {
  readonly detectDeviceDescriptor: ReturnType<typeof useDetectDeviceDescriptor>;
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly engineClient: EngineClient | null;
  readonly isCancelled: () => boolean;
  readonly pairingClientByIdRef?:
    | MutableRefObject<Map<string, EngineClient | null>>
    | undefined;
  readonly startRequest: symbol;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  const {
    detectDeviceDescriptor,
    dispatch,
    engineClient,
    isCancelled,
    pairingClientByIdRef,
    startRequest,
    tearleads,
  } = input;
  // The descriptor is sealed under the pairing nonce, so only the
  // approving device reads it, as a suggestion it asks its user to confirm.
  const descriptor = await detectDeviceDescriptor();
  if (isCancelled()) return;
  const outcome = engineClient
    ? await startEngineDevicePairing(engineClient, descriptor)
    : await tearleads.devices.startPairing({ descriptor });
  if (!isCancelled()) {
    if (outcome.status === "started") {
      pairingClientByIdRef?.current.set(
        outcome.pairing.pairingId,
        engineClient,
      );
    }
    dispatchStartOutcome(outcome, startRequest, dispatch);
    return;
  }
  if (outcome.status === "started") {
    void (engineClient
      ? cancelEngineDevicePairing(engineClient, outcome.pairing.pairingId)
      : tearleads.devices.cancelPairing(outcome.pairing.pairingId));
  }
}

export function useStartPairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  pairingClientByIdRef?: MutableRefObject<Map<string, EngineClient | null>>,
) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const engineClientRef = useRef(engineClient);
  engineClientRef.current = engineClient;
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  const startRequest = state.status === "starting" ? state.request : null;

  useEffect(() => {
    if (startRequest === null) return;
    let cancelled = false;
    startOrCancelPairing({
      detectDeviceDescriptor,
      dispatch,
      engineClient: engineClientRef.current,
      isCancelled: () => cancelled,
      pairingClientByIdRef,
      startRequest,
      tearleads,
    }).catch((error: unknown) => {
      if (cancelled) return;
      dispatch({
        message:
          error instanceof Error
            ? error.message
            : "Could not start device pairing.",
        request: startRequest,
        type: "start-failed",
      });
    });
    return () => {
      cancelled = true;
    };
  }, [
    detectDeviceDescriptor,
    dispatch,
    pairingClientByIdRef,
    startRequest,
    tearleads,
  ]);
}

function dispatchPollOutcome(
  outcome: Awaited<
    ReturnType<ReturnType<typeof useTearleads>["devices"]["pollPairing"]>
  >,
  pollingId: string,
  dispatch: Dispatch<PairThisDeviceEvent>,
) {
  if (outcome.status === "expired") {
    dispatch({
      message: "This pairing code expired. Generate a new code and try again.",
      pairingId: pollingId,
      type: "expired",
    });
    return;
  }
  if (outcome.status === "approved") {
    dispatch({
      pairingId: pollingId,
      signingFingerprint: outcome.signingFingerprint,
      type: "approved",
      userId: outcome.userId,
    });
  }
}

async function runPairingPoll(input: {
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly engineClient: EngineClient | null;
  readonly isCancelled: () => boolean;
  readonly pollingId: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
}) {
  try {
    const outcome = input.engineClient
      ? await pollEngineDevicePairing(input.engineClient, input.pollingId)
      : await input.tearleads.devices.pollPairing(input.pollingId);
    if (input.isCancelled()) return;
    dispatchPollOutcome(outcome, input.pollingId, input.dispatch);
  } catch (error: unknown) {
    if (input.isCancelled()) return;
    input.dispatch({
      message:
        error instanceof Error
          ? error.message
          : "Could not verify pairing approval.",
      pairingId: input.pollingId,
      type: "poll-failed",
    });
  }
}

export function usePollPairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  pairingClientByIdRef?: MutableRefObject<Map<string, EngineClient | null>>,
) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const engineClientRef = useRef(engineClient);
  engineClientRef.current = engineClient;
  const pollingId =
    state.status === "awaiting-approval" ? state.pairing.pairingId : null;

  useEffect(() => {
    if (pollingId === null) return;
    let cancelled = false;
    let inFlight = false;
    const pollOnce = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      const startedClient = pairingClientByIdRef?.current.has(pollingId)
        ? (pairingClientByIdRef.current.get(pollingId) ?? null)
        : engineClientRef.current;
      await runPairingPoll({
        dispatch,
        engineClient: startedClient,
        isCancelled: () => cancelled,
        pollingId,
        tearleads,
      });
      inFlight = false;
    };
    const timer = setInterval(() => void pollOnce(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [dispatch, pairingClientByIdRef, pollingId, tearleads]);
}

function finishErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Could not finish device pairing.";
}

function dispatchFinishError(
  error: unknown,
  request: symbol,
  dispatch: Dispatch<PairThisDeviceEvent>,
): void {
  const twoFactorCode = twoFactorRefusal(error);
  if (twoFactorCode) {
    dispatch({
      message: TWO_FACTOR_MESSAGES[twoFactorCode],
      prompt: twoFactorCode,
      request,
      type: "two-factor-required",
    });
    return;
  }
  dispatch({
    message: finishErrorMessage(error),
    request,
    type: "complete-failed",
  });
}

function buildCompletePairingOptions(
  twoFactor: SessionTwoFactorCode | undefined,
  allowIdentitySwitch: boolean,
): CompleteDevicePairingOptions | undefined {
  if (twoFactor && allowIdentitySwitch) {
    return { switchActiveIdentity: true, twoFactor };
  }
  if (twoFactor) {
    return { twoFactor };
  }
  if (allowIdentitySwitch) {
    return { switchActiveIdentity: true };
  }
  return undefined;
}

export function useCompletePairingEffect(input: {
  readonly allowIdentitySwitch: boolean;
  readonly clearCancellablePairingId: () => void;
  readonly completePairing: CompletePairingFn;
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly mountedRef: { current: boolean };
  readonly onPaired: (result: PairedDeviceResult) => void;
  readonly state: PairThisDeviceState;
}) {
  const {
    allowIdentitySwitch,
    clearCancellablePairingId,
    completePairing,
    dispatch,
    mountedRef,
    onPaired,
    state,
  } = input;
  const startedRequestRef = useRef<symbol | null>(null);
  const completing = state.status === "completing" ? state : null;
  const completingPairingId = completing?.pairing.pairingId ?? null;
  const completingFingerprint = completing?.signingFingerprint ?? null;
  const completingRequest = completing?.request ?? null;
  const completingTwoFactor = completing?.twoFactor;

  useEffect(() => {
    if (
      completingPairingId === null ||
      completingFingerprint === null ||
      completingRequest === null ||
      startedRequestRef.current === completingRequest
    ) {
      return;
    }
    startedRequestRef.current = completingRequest;
    const options = buildCompletePairingOptions(
      completingTwoFactor,
      allowIdentitySwitch,
    );
    void completePairing(completingPairingId, completingFingerprint, options)
      .then((finished) => {
        if (!mountedRef.current) return;
        if (finished.status === "paired") {
          clearCancellablePairingId();
          dispatch({ request: completingRequest, type: "paired" });
          onPaired({
            deviceId: finished.deviceId,
            signingFingerprint: finished.signingFingerprint,
            userId: finished.userId,
          });
          return;
        }
        dispatch({
          message: `Could not finish device pairing: ${finished.reason}`,
          request: completingRequest,
          type: "complete-failed",
        });
      })
      .catch((error: unknown) => {
        if (!mountedRef.current) return;
        dispatchFinishError(error, completingRequest, dispatch);
      });
  }, [
    allowIdentitySwitch,
    clearCancellablePairingId,
    completePairing,
    completingFingerprint,
    completingPairingId,
    completingRequest,
    completingTwoFactor,
    dispatch,
    mountedRef,
    onPaired,
  ]);
}

export function useCopyPairingToken(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  mountedRef: { current: boolean },
) {
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    },
    [],
  );
  return useCallback(() => {
    if (state.status !== "awaiting-approval") return;
    const { pairingId, token } = state.pairing;
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      dispatch({
        message:
          "Clipboard is unavailable here. Select and copy the pairing code above.",
        pairingId,
        type: "copy-failed",
      });
      return;
    }
    const request = Symbol("copy-pairing-code");
    void clipboard
      .writeText(token)
      .then(() => {
        if (!mountedRef.current) return;
        dispatch({ pairingId, request, type: "copied" });
        if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = setTimeout(() => {
          if (mountedRef.current) {
            dispatch({ pairingId, request, type: "copy-reset" });
          }
          copyResetTimerRef.current = null;
        }, COPY_RESET_MS);
      })
      .catch(() => {
        if (mountedRef.current) {
          dispatch({
            message:
              "Could not copy automatically. Select and copy the pairing code above.",
            pairingId,
            type: "copy-failed",
          });
        }
      });
  }, [dispatch, mountedRef, state]);
}

function accountSwitchGuidance(
  localIdentitySwitchingAvailable: boolean,
  variant: "awaiting" | "confirming",
): string {
  if (localIdentitySwitchingAvailable) {
    return variant === "awaiting"
      ? "Your current identity stays saved in Identity Manager. Pairing adds and switches to the approved account."
      : "Your current identity stays saved in Identity Manager; this device will switch to the account above.";
  }
  return variant === "awaiting"
    ? "Pairing will replace the current session in this pane with the approved account."
    : "This device will switch to the account above and replace the current session in this pane.";
}

export function resolveSwitchGuidance(input: {
  readonly allowIdentitySwitch: boolean;
  readonly currentSessionAuthenticated: boolean;
  readonly currentSigningFingerprint: string | null;
  readonly localIdentitySwitchingAvailable: boolean;
  readonly state: PairThisDeviceState;
}) {
  const {
    allowIdentitySwitch,
    currentSessionAuthenticated,
    currentSigningFingerprint,
    localIdentitySwitchingAvailable,
    state,
  } = input;
  const accountSwitchNotice =
    allowIdentitySwitch && currentSigningFingerprint !== null
      ? accountSwitchGuidance(localIdentitySwitchingAvailable, "awaiting")
      : null;
  const confirmingTarget =
    state.status === "confirming-approval" ? state.signingFingerprint : null;
  const alreadySignedInSameAccount =
    confirmingTarget !== null &&
    currentSessionAuthenticated &&
    currentSigningFingerprint === confirmingTarget;
  const confirmSwitchNotice =
    allowIdentitySwitch &&
    confirmingTarget !== null &&
    currentSigningFingerprint !== null &&
    currentSigningFingerprint !== confirmingTarget
      ? accountSwitchGuidance(localIdentitySwitchingAvailable, "confirming")
      : null;
  return {
    accountSwitchNotice,
    alreadySignedInSameAccount,
    confirmSwitchNotice,
  };
}
