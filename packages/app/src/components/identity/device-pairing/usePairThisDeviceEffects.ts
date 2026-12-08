import type {
  FinishDevicePairingOutcome,
  SessionTwoFactorCode,
} from "@tearleads/client-sdk";
import { type Dispatch, useCallback, useEffect, useRef, useState } from "react";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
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

export function useStartPairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
) {
  const tearleads = useTearleads();
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  const startRequest = state.status === "starting" ? state.request : null;

  useEffect(() => {
    if (startRequest === null) return;
    let cancelled = false;
    const start = async () => {
      // The descriptor is sealed under the pairing nonce, so only the
      // approving device reads it, as a suggestion it asks its user to confirm.
      const descriptor = await detectDeviceDescriptor();
      if (cancelled) return;
      const outcome = await tearleads.devices.startPairing({ descriptor });
      if (!cancelled) {
        dispatchStartOutcome(outcome, startRequest, dispatch);
      } else if (outcome.status === "started") {
        void tearleads.devices.cancelPairing(outcome.pairing.pairingId);
      }
    };
    start().catch((error: unknown) => {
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
  }, [detectDeviceDescriptor, dispatch, startRequest, tearleads]);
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
  readonly isCancelled: () => boolean;
  readonly pollingId: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
}) {
  try {
    const outcome = await input.tearleads.devices.pollPairing(input.pollingId);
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
) {
  const tearleads = useTearleads();
  const pollingId =
    state.status === "awaiting-approval" ? state.pairing.pairingId : null;

  useEffect(() => {
    if (pollingId === null) return;
    let cancelled = false;
    let inFlight = false;
    const pollOnce = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      await runPairingPoll({
        dispatch,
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
  }, [dispatch, pollingId, tearleads]);
}

function finishErrorMessage(error: unknown): string {
  if (
    error instanceof Error &&
    error.name === "UserDeviceEnrollmentConflictError"
  ) {
    return "This device is already enrolled on that account. Switch to it in Identity Manager, or remove the existing device entry before pairing again.";
  }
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
  const [copyError, setCopyError] = useState<string | null>(null);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    },
    [],
  );
  const handleCopy = useCallback(() => {
    if (state.status !== "awaiting-approval") return;
    const { pairingId, token } = state.pairing;
    setCopyError(null);
    const clipboard = navigator.clipboard;
    if (!clipboard) {
      setCopyError(
        "Clipboard is unavailable here. Select and copy the pairing code above.",
      );
      return;
    }
    void clipboard
      .writeText(token)
      .then(() => {
        if (!mountedRef.current) return;
        dispatch({ pairingId, type: "copied" });
        if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = setTimeout(() => {
          if (mountedRef.current) dispatch({ pairingId, type: "copy-reset" });
          copyResetTimerRef.current = null;
        }, COPY_RESET_MS);
      })
      .catch(() => {
        if (mountedRef.current) {
          setCopyError(
            "Could not copy automatically. Select and copy the pairing code above.",
          );
        }
      });
  }, [dispatch, mountedRef, state]);
  return { clearCopyError: () => setCopyError(null), copyError, handleCopy };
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
