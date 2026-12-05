import type { SessionTwoFactorCode } from "@tearleads/client-sdk";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useReducer,
  useRef,
} from "react";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
import { useDetectDeviceDescriptor } from "../../../providers/host/useDetectDeviceDescriptor";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useMiniAppDetailBackAction } from "../../mini-app/useMiniAppDetailBackAction";
import { PairThisDeviceView } from "./PairThisDeviceView";
import {
  createInitialPairThisDeviceState,
  type PairThisDeviceEvent,
  type PairThisDeviceState,
  transitionPairThisDevice,
} from "./pairThisDeviceState";
import "./DevicePairing.css";

const POLL_INTERVAL_MS = 2_000;

interface PairThisDevicePanelProps {
  readonly onBack: () => void;
  readonly onPaired: () => void;
}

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

function useStartPairingEffect(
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

function usePollPairingEffect(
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
    message:
      error instanceof Error
        ? error.message
        : "Could not finish device pairing.",
    request,
    type: "complete-failed",
  });
}

function useCompletePairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  mountedRef: { current: boolean },
  onPaired: () => void,
) {
  const { completeDevicePairing } = useIdentity();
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
    const options = completingTwoFactor
      ? { twoFactor: completingTwoFactor }
      : undefined;
    void completeDevicePairing(
      completingPairingId,
      completingFingerprint,
      options,
    )
      .then((finished) => {
        if (!mountedRef.current) return;
        if (finished.status === "paired") {
          onPaired();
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
    completeDevicePairing,
    completingFingerprint,
    completingPairingId,
    completingRequest,
    completingTwoFactor,
    dispatch,
    mountedRef,
    onPaired,
  ]);
}

function getCancellablePairingId(state: PairThisDeviceState): string | null {
  if (
    state.status === "awaiting-approval" ||
    state.status === "confirming-approval" ||
    state.status === "completing" ||
    state.status === "awaiting-two-factor"
  ) {
    return state.pairing.pairingId;
  }
  return state.status === "error" ? (state.pairingId ?? null) : null;
}

export function PairThisDevicePanel({
  onBack,
  onPaired,
}: PairThisDevicePanelProps) {
  const tearleads = useTearleads();
  const initialRequestRef = useRef<symbol | null>(null);
  if (initialRequestRef.current === null) {
    initialRequestRef.current = Symbol("initial-pairing");
  }
  const [state, dispatch] = useReducer(
    transitionPairThisDevice,
    initialRequestRef.current,
    createInitialPairThisDeviceState,
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const cancellablePairingIdRef = useRef<string | null>(null);
  cancellablePairingIdRef.current = getCancellablePairingId(state);

  useStartPairingEffect(state, dispatch);
  usePollPairingEffect(state, dispatch);
  useCompletePairingEffect(state, dispatch, mountedRef, onPaired);

  const cancelActive = useCallback(() => {
    const pairingId = cancellablePairingIdRef.current;
    if (pairingId) {
      void tearleads.devices.cancelPairing(pairingId);
    }
  }, [tearleads]);

  useEffect(() => () => cancelActive(), [cancelActive]);

  const handleBack = useCallback(() => {
    cancelActive();
    onBack();
  }, [cancelActive, onBack]);

  useMiniAppDetailBackAction(
    state.status === "completing"
      ? null
      : { label: "Back", onBack: handleBack, priority: 200 },
  );

  const handleRetry = useCallback(() => {
    cancelActive();
    dispatch({ request: Symbol("retry-pairing"), type: "start" });
  }, [cancelActive]);

  const handleCopy = useCallback(() => {
    if (state.status !== "awaiting-approval") return;
    const { pairingId, token } = state.pairing;
    const clipboard = navigator.clipboard;
    if (!clipboard) return;
    void clipboard
      .writeText(token)
      .then(() => dispatch({ pairingId, type: "copied" }))
      .catch(() => undefined);
  }, [state]);

  const handleConfirmApproval = useCallback(() => {
    dispatch({
      request: Symbol("finish-pairing"),
      type: "confirm-approval",
    });
  }, []);

  const handleSubmitTwoFactor = useCallback(
    async (twoFactor: SessionTwoFactorCode): Promise<boolean> => {
      dispatch({
        request: Symbol("finish-pairing-2fa"),
        twoFactor,
        type: "submit-two-factor",
      });
      return true;
    },
    [],
  );

  return (
    <PairThisDeviceView
      onBack={handleBack}
      onConfirmApproval={handleConfirmApproval}
      onCopy={handleCopy}
      onRetry={handleRetry}
      onSubmitTwoFactor={handleSubmitTwoFactor}
      state={state}
    />
  );
}
