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
}

async function pollPairingOnce(input: {
  readonly activePairingIdRef: { current: string | null };
  readonly completeDevicePairing: ReturnType<
    typeof useIdentity
  >["completeDevicePairing"];
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly isCancelled: () => boolean;
  readonly pairingId: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  const { activePairingIdRef, dispatch, isCancelled, pairingId } = input;
  const outcome = await input.tearleads.devices.pollPairing(pairingId);
  if (isCancelled()) return;
  if (outcome.status === "expired") {
    activePairingIdRef.current = null;
    dispatch({
      message: "This pairing code expired. Generate a new code and try again.",
      pairingId,
      type: "expired",
    });
    return;
  }
  if (outcome.status !== "approved") return;
  const request = Symbol("finish-pairing");
  dispatch({ pairingId, request, type: "approved" });
  const finished = await input.completeDevicePairing(
    pairingId,
    outcome.signingFingerprint,
  );
  if (isCancelled()) return;
  if (finished.status === "paired") {
    activePairingIdRef.current = null;
    return;
  }
  dispatch({
    message: `Could not finish device pairing: ${finished.reason}`,
    request,
    type: "complete-failed",
  });
}

function reportPollFailure(
  dispatch: Dispatch<PairThisDeviceEvent>,
  pairingId: string,
  error: unknown,
): void {
  const request = Symbol("poll-error");
  dispatch({ pairingId, request, type: "approved" });
  dispatch({
    message:
      error instanceof Error
        ? error.message
        : "Could not verify pairing approval.",
    request,
    type: "complete-failed",
  });
}

function usePollActivePairing(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  activePairingIdRef: { current: string | null },
) {
  const tearleads = useTearleads();
  const { completeDevicePairing } = useIdentity();

  useEffect(() => {
    if (state.status !== "awaiting-approval") return;
    const { pairingId } = state.pairing;
    let cancelled = false;
    let inFlight = false;
    const runPoll = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        await pollPairingOnce({
          activePairingIdRef,
          completeDevicePairing,
          dispatch,
          isCancelled: () => cancelled,
          pairingId,
          tearleads,
        });
      } catch (error: unknown) {
        if (!cancelled) reportPollFailure(dispatch, pairingId, error);
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void runPoll(), POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activePairingIdRef, completeDevicePairing, dispatch, state, tearleads]);
}

function usePairingLifecycle(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  activePairingIdRef: { current: string | null },
) {
  const tearleads = useTearleads();

  const startFreshPairing = useCallback(
    async (request: symbol) => {
      try {
        const outcome = await tearleads.devices.startPairing();
        if (outcome.status === "started") {
          activePairingIdRef.current = outcome.pairing.pairingId;
          dispatch({ pairing: outcome.pairing, request, type: "started" });
          return;
        }
        dispatch({
          message: `Could not start device pairing: ${outcome.reason}`,
          request,
          type: "start-failed",
        });
      } catch (error: unknown) {
        dispatch({
          message:
            error instanceof Error
              ? error.message
              : "Could not start device pairing.",
          request,
          type: "start-failed",
        });
      }
    },
    [activePairingIdRef, dispatch, tearleads],
  );

  useEffect(() => {
    if (state.status !== "starting") return;
    void startFreshPairing(state.request);
  }, [startFreshPairing, state]);

  usePollActivePairing(state, dispatch, activePairingIdRef);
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

export function PairThisDevicePanel({ onBack }: PairThisDevicePanelProps) {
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

  usePairingLifecycle(state, dispatch, activePairingIdRef);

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
