import type {
  SessionTwoFactorCode,
  StartedDevicePairing,
} from "@tearleads/client-sdk";
import encodeQR from "qr";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import {
  MiniAppButton,
  MiniAppModalHighlight,
  MiniAppStatePanel,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../mini-app/MiniAppLayout";
import { useMiniAppDetailBackAction } from "../../mini-app/useMiniAppDetailBackAction";
import { TwoFactorSignInForm } from "../TwoFactorSignInForm";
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

function useStartPairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
) {
  const tearleads = useTearleads();
  const startRequest = state.status === "starting" ? state.request : null;

  useEffect(() => {
    if (startRequest === null) return;
    let cancelled = false;
    void tearleads.devices
      .startPairing()
      .then((outcome) => {
        if (cancelled) {
          if (outcome.status === "started") {
            void tearleads.devices.cancelPairing(outcome.pairing.pairingId);
          }
          return;
        }
        if (outcome.status === "started") {
          dispatch({
            pairing: outcome.pairing,
            request: startRequest,
            type: "started",
          });
          return;
        }
        dispatch({
          message: `Could not start device pairing: ${outcome.reason}`,
          request: startRequest,
          type: "start-failed",
        });
      })
      .catch((error: unknown) => {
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
  }, [dispatch, startRequest, tearleads]);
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
      request: Symbol("finish-pairing"),
      signingFingerprint: outcome.signingFingerprint,
      type: "approved",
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

function AwaitingApprovalBody({
  copied,
  onBack,
  onCopy,
  onRetry,
  pairing,
}: {
  readonly copied: boolean;
  readonly onBack: () => void;
  readonly onCopy: () => void;
  readonly onRetry: () => void;
  readonly pairing: StartedDevicePairing;
}) {
  const qrDataUrl = useMemo(() => {
    const svg = encodeQR(pairing.token, "svg", { border: 4, ecc: "medium" });
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  }, [pairing.token]);

  return (
    <div className="device-pairing-initiator">
      <img
        alt="Device pairing QR code"
        className="device-pairing-qr"
        src={qrDataUrl}
      />
      <MiniAppStatus>
        Verify this security code matches on your other device:
      </MiniAppStatus>
      <MiniAppModalHighlight className="device-pairing-sas">
        {pairing.sasCode}
      </MiniAppModalHighlight>
      <MiniAppToolbar wrap>
        <MiniAppButton onClick={onBack} type="button" variant="ghost">
          Back
        </MiniAppButton>
        <MiniAppButton onClick={onCopy} type="button">
          {copied ? "Copied!" : "Copy pairing code"}
        </MiniAppButton>
        <MiniAppButton onClick={onRetry} type="button" variant="ghost">
          New code
        </MiniAppButton>
      </MiniAppToolbar>
    </div>
  );
}

function PairThisDeviceView({
  onBack,
  onCopy,
  onRetry,
  onSubmitTwoFactor,
  state,
}: {
  readonly onBack: () => void;
  readonly onCopy: () => void;
  readonly onRetry: () => void;
  readonly onSubmitTwoFactor: (
    twoFactor: SessionTwoFactorCode,
  ) => Promise<boolean>;
  readonly state: PairThisDeviceState;
}) {
  if (state.status === "starting" || state.status === "completing") {
    const starting = state.status === "starting";
    return (
      <MiniAppStatePanel
        busy
        description={
          starting
            ? "Generating fresh device keys and a one-time pairing code."
            : "Verifying your account's device chain and signing this device in."
        }
        title={starting ? "Preparing device pairing" : "Completing pairing"}
      >
        {starting && (
          <MiniAppToolbar wrap>
            <MiniAppButton onClick={onBack} type="button" variant="ghost">
              Back
            </MiniAppButton>
          </MiniAppToolbar>
        )}
      </MiniAppStatePanel>
    );
  }

  if (state.status === "awaiting-two-factor") {
    return (
      <MiniAppStatePanel
        description="Two-factor authentication is required to finish signing this device in."
        title="Verify two-factor code"
      >
        <MiniAppStatus role="alert" tone="error">
          {state.message}
        </MiniAppStatus>
        <TwoFactorSignInForm
          authenticate={onSubmitTwoFactor}
          authenticating={false}
        />
        <MiniAppToolbar wrap>
          <MiniAppButton onClick={onBack} type="button" variant="ghost">
            Back
          </MiniAppButton>
        </MiniAppToolbar>
      </MiniAppStatePanel>
    );
  }

  if (state.status === "expired" || state.status === "error") {
    return (
      <MiniAppStatePanel
        description={state.message}
        title={
          state.status === "expired"
            ? "Pairing code expired"
            : "Could not pair this device"
        }
      >
        <MiniAppToolbar wrap>
          <MiniAppButton onClick={onBack} type="button" variant="ghost">
            Back
          </MiniAppButton>
          <MiniAppButton onClick={onRetry} type="button">
            Generate new code
          </MiniAppButton>
        </MiniAppToolbar>
      </MiniAppStatePanel>
    );
  }

  return (
    <MiniAppStatePanel
      description="Scan this QR code from a signed-in Tearleads device, or paste the pairing code there."
      title="Pair this device"
    >
      <AwaitingApprovalBody
        copied={state.copied}
        onBack={onBack}
        onCopy={onCopy}
        onRetry={onRetry}
        pairing={state.pairing}
      />
    </MiniAppStatePanel>
  );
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

  // Derive the cancellable pairing id directly from the reducer state.
  const cancellablePairingId =
    state.status === "awaiting-approval" ||
    state.status === "awaiting-two-factor"
      ? state.pairing.pairingId
      : null;
  const cancellablePairingIdRef = useRef<string | null>(null);
  cancellablePairingIdRef.current = cancellablePairingId;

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
      onCopy={handleCopy}
      onRetry={handleRetry}
      onSubmitTwoFactor={handleSubmitTwoFactor}
      state={state}
    />
  );
}
