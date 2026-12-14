import type {
  EngineClient,
  FinishDevicePairingOutcome,
  RootPublicIdentity,
  SessionTwoFactorCode,
} from "@tearleads/client-sdk";
import { type Dispatch, type MutableRefObject, useEffect, useRef } from "react";
import {
  TWO_FACTOR_MESSAGES,
  twoFactorRefusal,
} from "../../../identity/useAuthenticateAction";
import { useOptionalEngineHost } from "../../../providers/engine/EngineProvider";
import {
  cancelEngineDevicePairing,
  type EnginePollDevicePairingOutcome,
  pollEngineDevicePairing,
  startEngineDevicePairing,
} from "../../../providers/engine/enginePairingAndDevices";
import {
  openEphemeralPairingEngineClient,
  type RustPairingHandoffProvider,
} from "../../../providers/engine/enginePairingInitiator";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useDetectDeviceDescriptor } from "../../../providers/host/useDetectDeviceDescriptor";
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

function releaseEphemeralPairingClient(
  openedEphemeral: EngineClient | null,
  ephemeralClientsRef?: MutableRefObject<Set<EngineClient>>,
): Promise<void> {
  if (!openedEphemeral) {
    return Promise.resolve();
  }
  ephemeralClientsRef?.current.delete(openedEphemeral);
  return openedEphemeral.close().catch(() => undefined);
}

async function resolveStartPairingClient(input: {
  readonly engineClient: EngineClient | null;
  readonly ephemeralClientsRef?:
    | MutableRefObject<Set<EngineClient>>
    | undefined;
  readonly hostConfig: ReturnType<typeof useOptionalAppHostConfig>;
  readonly isCancelled: () => boolean;
  readonly rustEngineMode: boolean;
}): Promise<{
  readonly activeClient: EngineClient | null;
  readonly cancelled: boolean;
  readonly openedEphemeral: EngineClient | null;
}> {
  if (
    input.engineClient ||
    !input.rustEngineMode ||
    !input.hostConfig?.createEngineClient
  ) {
    return {
      activeClient: input.engineClient,
      cancelled: false,
      openedEphemeral: null,
    };
  }
  const openedEphemeral = await openEphemeralPairingEngineClient(
    input.hostConfig,
  );
  if (input.isCancelled()) {
    await openedEphemeral?.close().catch(() => undefined);
    return { activeClient: null, cancelled: true, openedEphemeral: null };
  }
  if (openedEphemeral) {
    input.ephemeralClientsRef?.current.add(openedEphemeral);
  }
  return {
    activeClient: openedEphemeral,
    cancelled: false,
    openedEphemeral,
  };
}

function cancelStartedPairingAfterAbort(input: {
  readonly activeClient: EngineClient | null;
  readonly ephemeralClientsRef?:
    | MutableRefObject<Set<EngineClient>>
    | undefined;
  readonly openedEphemeral: EngineClient | null;
  readonly outcome: Awaited<ReturnType<typeof startEngineDevicePairing>>;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): void {
  const {
    activeClient,
    ephemeralClientsRef,
    openedEphemeral,
    outcome,
    tearleads,
  } = input;
  if (outcome.status !== "started") {
    void releaseEphemeralPairingClient(openedEphemeral, ephemeralClientsRef);
    return;
  }
  void (
    activeClient
      ? cancelEngineDevicePairing(activeClient, outcome.pairing.pairingId)
      : tearleads.devices.cancelPairing(outcome.pairing.pairingId)
  ).finally(() => {
    void releaseEphemeralPairingClient(openedEphemeral, ephemeralClientsRef);
  });
}

async function startOrCancelPairing(input: {
  readonly detectDeviceDescriptor: ReturnType<typeof useDetectDeviceDescriptor>;
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly engineClient: EngineClient | null;
  readonly ephemeralClientsRef?:
    | MutableRefObject<Set<EngineClient>>
    | undefined;
  readonly hostConfig: ReturnType<typeof useOptionalAppHostConfig>;
  readonly isCancelled: () => boolean;
  readonly pairingClientByIdRef?:
    | MutableRefObject<Map<string, EngineClient | null>>
    | undefined;
  readonly rustEngineMode: boolean;
  readonly startRequest: symbol;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  const {
    detectDeviceDescriptor,
    dispatch,
    ephemeralClientsRef,
    isCancelled,
    pairingClientByIdRef,
    startRequest,
    tearleads,
  } = input;
  // The descriptor is sealed under the pairing nonce, so only the
  // approving device reads it, as a suggestion it asks its user to confirm.
  const descriptor = await detectDeviceDescriptor();
  if (isCancelled()) return;
  const resolved = await resolveStartPairingClient(input);
  if (resolved.cancelled) return;
  const { activeClient, openedEphemeral } = resolved;
  const outcome = activeClient
    ? await startEngineDevicePairing(activeClient, descriptor)
    : await tearleads.devices.startPairing({ descriptor });
  if (isCancelled()) {
    cancelStartedPairingAfterAbort({
      activeClient,
      ephemeralClientsRef,
      openedEphemeral,
      outcome,
      tearleads,
    });
    return;
  }
  if (outcome.status === "started") {
    pairingClientByIdRef?.current.set(outcome.pairing.pairingId, activeClient);
  } else {
    await releaseEphemeralPairingClient(openedEphemeral, ephemeralClientsRef);
  }
  dispatchStartOutcome(outcome, startRequest, dispatch);
}

export function useStartPairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  pairingClientByIdRef?: MutableRefObject<Map<string, EngineClient | null>>,
  ephemeralClientsRef?: MutableRefObject<Set<EngineClient>>,
) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const engineHost = useOptionalEngineHost();
  const hostConfig = useOptionalAppHostConfig();
  const engineClientRef = useRef(engineClient);
  engineClientRef.current = engineClient;
  const rustEngineMode = Boolean(
    engineHost?.lifecycleSnapshot.hasLifecycleOwner &&
      hostConfig?.createEngineClient,
  );
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  const startRequest = state.status === "starting" ? state.request : null;

  useEffect(() => {
    if (startRequest === null) return;
    let cancelled = false;
    startOrCancelPairing({
      detectDeviceDescriptor,
      dispatch,
      engineClient: engineClientRef.current,
      ephemeralClientsRef,
      hostConfig,
      isCancelled: () => cancelled,
      pairingClientByIdRef,
      rustEngineMode,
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
    ephemeralClientsRef,
    hostConfig,
    pairingClientByIdRef,
    rustEngineMode,
    startRequest,
    tearleads,
  ]);
}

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
