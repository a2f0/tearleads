import type { EngineClient, SessionTwoFactorCode } from "@tearleads/client-sdk";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { cancelEngineDevicePairing } from "../../../providers/engine/enginePairingAndDevices";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import { useMiniAppDetailBackAction } from "../../mini-app/useMiniAppDetailBackAction";
import { PairThisDeviceView } from "./PairThisDeviceView";
import {
  createInitialPairThisDeviceState,
  type PairThisDeviceState,
  transitionPairThisDevice,
} from "./pairThisDeviceState";
import {
  type CompletePairingFn,
  type PairedDeviceResult,
  resolveSwitchGuidance,
  useCompletePairingEffect,
  useCopyPairingToken,
  usePollPairingEffect,
  useStartPairingEffect,
} from "./usePairThisDeviceEffects";
import "./DevicePairing.css";

export type { PairedDeviceResult };

interface PairThisDevicePanelProps {
  /**
   * When true, completing pairing may switch away from another active identity
   * (saving it in Identity Manager when local identity switching is enabled).
   */
  readonly allowIdentitySwitch?: boolean | undefined;
  readonly cancelLabel?: string | undefined;
  /** Whether the current identity is actively signed in (for same-account guidance). */
  readonly currentSessionAuthenticated?: boolean | undefined;
  /** Render compactly inside a modal that already provides its own heading. */
  readonly embedded?: boolean | undefined;
  readonly onBack: () => void;
  readonly onBusyChange?: ((busy: boolean) => void) | undefined;
  readonly onCompletePairing?: CompletePairingFn | undefined;
  readonly onPaired: (result: PairedDeviceResult) => void;
  /** Register the mini-app toolbar Back action (true in onboarding, false in modals). */
  readonly registerBackAction?: boolean | undefined;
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

function usePairThisDeviceLifecycle(input: {
  readonly allowIdentitySwitch: boolean;
  readonly onBusyChange?: ((busy: boolean) => void) | undefined;
  readonly onCompletePairing?: CompletePairingFn | undefined;
  readonly onPaired: (result: PairedDeviceResult) => void;
}) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const tearleadsRef = useRef(tearleads);
  tearleadsRef.current = tearleads;
  const engineClientRef = useRef(engineClient);
  engineClientRef.current = engineClient;
  const pairingClientByIdRef = useRef(new Map<string, EngineClient | null>());
  const identity = useIdentity();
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

  const completing = state.status === "completing";
  const { onBusyChange } = input;
  useEffect(() => {
    onBusyChange?.(completing);
  }, [completing, onBusyChange]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  const cancellablePairingIdRef = useRef<string | null>(null);
  cancellablePairingIdRef.current = getCancellablePairingId(state);

  const clearCancellablePairingId = useCallback(() => {
    const pairingId = cancellablePairingIdRef.current;
    if (pairingId) {
      pairingClientByIdRef.current.delete(pairingId);
    }
    cancellablePairingIdRef.current = null;
  }, []);

  useEffect(() => {
    if (
      state.status === "starting" ||
      state.status === "paired" ||
      state.status === "expired" ||
      (state.status === "error" && !state.pairingId)
    ) {
      pairingClientByIdRef.current.clear();
    }
  }, [state]);

  useStartPairingEffect(state, dispatch, pairingClientByIdRef);
  usePollPairingEffect(state, dispatch, pairingClientByIdRef);
  useCompletePairingEffect({
    allowIdentitySwitch: input.allowIdentitySwitch,
    clearCancellablePairingId,
    completePairing: input.onCompletePairing ?? identity.completeDevicePairing,
    dispatch,
    mountedRef,
    onPaired: input.onPaired,
    state,
  });

  // Read client/tearleads through refs and pin cancel to the backend that
  // started the pairing so engine lifecycle changes never trigger the unmount
  // cleanup effect or cancel against a different backend.
  const cancelActive = useCallback(() => {
    const pairingId = cancellablePairingIdRef.current;
    if (!pairingId) return;
    cancellablePairingIdRef.current = null;
    const startedClient = pairingClientByIdRef.current.has(pairingId)
      ? (pairingClientByIdRef.current.get(pairingId) ?? null)
      : engineClientRef.current;
    pairingClientByIdRef.current.delete(pairingId);
    void (startedClient
      ? cancelEngineDevicePairing(startedClient, pairingId)
      : tearleadsRef.current.devices.cancelPairing(pairingId));
  }, []);
  useEffect(() => () => cancelActive(), [cancelActive]);

  return { cancelActive, dispatch, identity, mountedRef, state };
}

export function PairThisDevicePanel({
  allowIdentitySwitch = false,
  cancelLabel = "Back",
  currentSessionAuthenticated = false,
  embedded = false,
  onBack,
  onBusyChange,
  onCompletePairing,
  onPaired,
  registerBackAction = true,
}: PairThisDevicePanelProps) {
  const { cancelActive, dispatch, identity, mountedRef, state } =
    usePairThisDeviceLifecycle({
      allowIdentitySwitch,
      onBusyChange,
      onCompletePairing,
      onPaired,
    });

  const handleBack = useCallback(() => {
    cancelActive();
    onBack();
  }, [cancelActive, onBack]);

  useMiniAppDetailBackAction(
    !registerBackAction || state.status === "completing"
      ? null
      : { label: cancelLabel, onBack: handleBack, priority: 200 },
  );

  const handleCopy = useCopyPairingToken(state, dispatch, mountedRef);
  const handleRetry = useCallback(() => {
    cancelActive();
    dispatch({ request: Symbol("retry-pairing"), type: "start" });
  }, [cancelActive, dispatch]);
  const handleConfirmApproval = useCallback(() => {
    dispatch({ request: Symbol("finish-pairing"), type: "confirm-approval" });
  }, [dispatch]);
  const handleSubmitTwoFactor = useCallback(
    async (twoFactor: SessionTwoFactorCode): Promise<boolean> => {
      dispatch({
        request: Symbol("finish-pairing-2fa"),
        twoFactor,
        type: "submit-two-factor",
      });
      return true;
    },
    [dispatch],
  );

  const guidance = resolveSwitchGuidance({
    allowIdentitySwitch,
    currentSessionAuthenticated,
    currentSigningFingerprint: identity.signingFingerprint ?? null,
    localIdentitySwitchingAvailable:
      identity.localIdentitySwitchingAvailable ?? false,
    state,
  });

  return (
    <PairThisDeviceView
      accountSwitchNotice={guidance.accountSwitchNotice}
      alreadySignedInSameAccount={guidance.alreadySignedInSameAccount}
      cancelLabel={cancelLabel}
      confirmSwitchNotice={guidance.confirmSwitchNotice}
      embedded={embedded}
      onBack={handleBack}
      onConfirmApproval={handleConfirmApproval}
      onCopy={handleCopy}
      onRetry={handleRetry}
      onSubmitTwoFactor={handleSubmitTwoFactor}
      state={state}
    />
  );
}
