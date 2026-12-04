import type { StartedDevicePairing } from "@tearleads/client-sdk";
import encodeQR from "qr";
import {
  type Dispatch,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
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
  activePairingIdRef: { current: string | null },
) {
  const tearleads = useTearleads();
  const startRequest = state.status === "starting" ? state.request : null;

  useEffect(() => {
    if (startRequest === null) return;
    let cancelled = false;
    void tearleads.devices
      .startPairing()
      .then((outcome) => {
        if (outcome.status === "started") {
          if (cancelled) {
            void tearleads.devices.cancelPairing(outcome.pairing.pairingId);
            return;
          }
          activePairingIdRef.current = outcome.pairing.pairingId;
          dispatch({
            pairing: outcome.pairing,
            request: startRequest,
            type: "started",
          });
          return;
        }
        if (!cancelled) {
          dispatch({
            message: `Could not start device pairing: ${outcome.reason}`,
            request: startRequest,
            type: "start-failed",
          });
        }
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          dispatch({
            message:
              error instanceof Error
                ? error.message
                : "Could not start device pairing.",
            request: startRequest,
            type: "start-failed",
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activePairingIdRef, dispatch, startRequest, tearleads]);
}

function dispatchPollOutcome(
  outcome: Awaited<
    ReturnType<ReturnType<typeof useTearleads>["devices"]["pollPairing"]>
  >,
  pollingId: string,
  dispatch: Dispatch<PairThisDeviceEvent>,
  activePairingIdRef: { current: string | null },
) {
  if (outcome.status === "expired") {
    activePairingIdRef.current = null;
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
  readonly activePairingIdRef: { current: string | null };
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly isCancelled: () => boolean;
  readonly pollingId: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
}) {
  try {
    const outcome = await input.tearleads.devices.pollPairing(input.pollingId);
    if (input.isCancelled()) return;
    dispatchPollOutcome(
      outcome,
      input.pollingId,
      input.dispatch,
      input.activePairingIdRef,
    );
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
  activePairingIdRef: { current: string | null },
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
        activePairingIdRef,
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
  }, [activePairingIdRef, dispatch, pollingId, tearleads]);
}

function useCompletePairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  activePairingIdRef: { current: string | null },
  onPaired: () => void,
) {
  const { completeDevicePairing } = useIdentity();
  const startedRequestRef = useRef<symbol | null>(null);
  const completing = state.status === "completing" ? state : null;
  const completingPairingId = completing?.pairing.pairingId ?? null;
  const completingFingerprint = completing?.signingFingerprint ?? null;
  const completingRequest = completing?.request ?? null;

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
    // Completion is gated on the reducer's request symbol and startedRequestRef
    // so an approval state transition or callback identity change never drops
    // a finish failure or invokes finishPairing twice.
    void completeDevicePairing(completingPairingId, completingFingerprint)
      .then((finished) => {
        if (finished.status === "paired") {
          activePairingIdRef.current = null;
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
        dispatch({
          message:
            error instanceof Error
              ? error.message
              : "Could not finish device pairing.",
          request: completingRequest,
          type: "complete-failed",
        });
      });
  }, [
    activePairingIdRef,
    completeDevicePairing,
    completingFingerprint,
    completingPairingId,
    completingRequest,
    dispatch,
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
        Confirm this verification code matches your signed-in device:
      </MiniAppStatus>
      <MiniAppModalHighlight>
        <div className="device-pairing-sas">{pairing.sasCode}</div>
      </MiniAppModalHighlight>
      <MiniAppStatus>Waiting for approval on your other device…</MiniAppStatus>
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
  const activePairingIdRef = useRef<string | null>(null);

  useStartPairingEffect(state, dispatch, activePairingIdRef);
  usePollPairingEffect(state, dispatch, activePairingIdRef);
  useCompletePairingEffect(state, dispatch, activePairingIdRef, onPaired);

  const cancelActive = useCallback(() => {
    const pairingId = activePairingIdRef.current;
    activePairingIdRef.current = null;
    if (pairingId) {
      void tearleads.devices.cancelPairing(pairingId);
    }
  }, [tearleads]);

  useEffect(() => () => cancelActive(), [cancelActive]);

  const handleBack = useCallback(() => {
    cancelActive();
    onBack();
  }, [cancelActive, onBack]);

  useMiniAppDetailBackAction({
    label: "Back",
    onBack: handleBack,
    priority: 200,
  });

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

  if (state.status === "starting" || state.status === "completing") {
    return (
      <MiniAppStatePanel
        busy
        description={
          state.status === "starting"
            ? "Generating fresh device keys and a one-time pairing code."
            : "Verifying your account's device chain and signing this device in."
        }
        title={
          state.status === "starting"
            ? "Preparing device pairing"
            : "Completing pairing"
        }
      >
        <MiniAppToolbar wrap>
          <MiniAppButton onClick={handleBack} type="button" variant="ghost">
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
          <MiniAppButton onClick={handleBack} type="button" variant="ghost">
            Back
          </MiniAppButton>
          <MiniAppButton onClick={handleRetry} type="button">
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
        onBack={handleBack}
        onCopy={handleCopy}
        onRetry={handleRetry}
        pairing={state.pairing}
      />
    </MiniAppStatePanel>
  );
}
