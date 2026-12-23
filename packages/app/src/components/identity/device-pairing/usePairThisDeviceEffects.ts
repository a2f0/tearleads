import type {
  EngineClient,
  FinishDevicePairingOutcome,
  RootPublicIdentity,
  SessionTwoFactorCode,
} from "@tearleads/client-sdk";
import {
  type EnginePollDevicePairingOutcome,
  pollEngineDevicePairing,
} from "@tearleads/client-sdk/engine-workflows";
import { type Dispatch, type MutableRefObject, useEffect, useRef } from "react";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
import type { RustPairingHandoffProvider } from "../../../providers/engine/enginePairingInitiator";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import type { CompleteDevicePairingOptions } from "../../../providers/identity/IdentityProvider";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type {
  PairThisDeviceEvent,
  PairThisDeviceState,
} from "./pairThisDeviceState";

const POLL_INTERVAL_MS = 2_000;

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

function dispatchPollOutcome(
  outcome: EnginePollDevicePairingOutcome,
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
    const rootIdentity: RootPublicIdentity | undefined =
      "rootIdentity" in outcome ? outcome.rootIdentity : undefined;
    dispatch({
      pairingId: pollingId,
      ...(rootIdentity ? { rootIdentity } : {}),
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
  rustPairingHandoff: RustPairingHandoffProvider | undefined,
): CompleteDevicePairingOptions | undefined {
  if (!twoFactor && !allowIdentitySwitch && !rustPairingHandoff) {
    return undefined;
  }
  return {
    ...(allowIdentitySwitch ? { switchActiveIdentity: true } : {}),
    ...(rustPairingHandoff ? { rustPairingHandoff } : {}),
    ...(twoFactor ? { twoFactor } : {}),
  };
}

export function useCompletePairingEffect(input: {
  readonly allowIdentitySwitch: boolean;
  readonly clearCancellablePairingId: () => void;
  readonly completePairing: CompletePairingFn;
  readonly createPairingHandoff?:
    | ((
        pairingId: string,
        rootIdentity: RootPublicIdentity,
      ) => RustPairingHandoffProvider | undefined)
    | undefined;
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly mountedRef: { current: boolean };
  readonly onPaired: (result: PairedDeviceResult) => void;
  readonly state: PairThisDeviceState;
}) {
  const {
    allowIdentitySwitch,
    clearCancellablePairingId,
    completePairing,
    createPairingHandoff,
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
  const completingRootIdentity = completing?.rootIdentity;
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
    const rustPairingHandoff =
      completingRootIdentity && createPairingHandoff
        ? createPairingHandoff(completingPairingId, completingRootIdentity)
        : undefined;
    const options = buildCompletePairingOptions(
      completingTwoFactor,
      allowIdentitySwitch,
      rustPairingHandoff,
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
    completingRootIdentity,
    completingTwoFactor,
    createPairingHandoff,
    dispatch,
    mountedRef,
    onPaired,
  ]);
}

export {
  resolveSwitchGuidance,
  useCopyPairingToken,
} from "./pairThisDeviceHelpers";
