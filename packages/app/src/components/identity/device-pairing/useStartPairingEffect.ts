import type { EngineClient } from "@tearleads/client-sdk";
import {
  cancelEngineDevicePairing,
  type EngineStartDevicePairingOutcome,
  startEngineDevicePairing,
} from "@tearleads/client-sdk/engine-workflows";
import { type Dispatch, type MutableRefObject, useEffect, useRef } from "react";
import { openEphemeralPairingEngineClient } from "../../../providers/engine/enginePairingInitiator";
import { requireEngineClient } from "../../../providers/engine/requireEngineClient";
import { useIdentityEngineClient } from "../../../providers/engine/useIdentityEngineClient";
import { useOptionalAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { useDetectDeviceDescriptor } from "../../../providers/host/useDetectDeviceDescriptor";
import { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type {
  PairThisDeviceEvent,
  PairThisDeviceState,
} from "./pairThisDeviceState";

/** The engine client behind each pairing that this panel started. */
export type PairingClientsRef = MutableRefObject<Map<string, EngineClient>>;

type EphemeralClientsRef = MutableRefObject<Set<EngineClient>>;

function dispatchStartOutcome(
  outcome: EngineStartDevicePairingOutcome,
  request: symbol,
  dispatch: Dispatch<PairThisDeviceEvent>,
) {
  if (outcome.status === "started") {
    dispatch({ pairing: outcome.pairing, request, type: "started" });
    return;
  }
  if (outcome.status === "still-registered") {
    dispatch({ request, type: "still-registered" });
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
  ephemeralClientsRef: EphemeralClientsRef,
): Promise<void> {
  if (!openedEphemeral) {
    return Promise.resolve();
  }
  ephemeralClientsRef.current.delete(openedEphemeral);
  return openedEphemeral.close().catch(() => undefined);
}

async function resolveStartPairingClient(input: {
  readonly engineClient: EngineClient | null;
  readonly ephemeralClientsRef: EphemeralClientsRef;
  readonly hostConfig: ReturnType<typeof useOptionalAppHostConfig>;
  readonly isCancelled: () => boolean;
}): Promise<{
  readonly activeClient: EngineClient | null;
  readonly cancelled: boolean;
  readonly openedEphemeral: EngineClient | null;
}> {
  if (input.engineClient || !input.hostConfig) {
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
    input.ephemeralClientsRef.current.add(openedEphemeral);
  }
  return {
    activeClient: openedEphemeral,
    cancelled: false,
    openedEphemeral,
  };
}

function cancelStartedPairingAfterAbort(input: {
  readonly activeClient: EngineClient;
  readonly ephemeralClientsRef: EphemeralClientsRef;
  readonly openedEphemeral: EngineClient | null;
  readonly outcome: Awaited<ReturnType<typeof startEngineDevicePairing>>;
}): void {
  const { activeClient, ephemeralClientsRef, openedEphemeral, outcome } = input;
  if (outcome.status !== "started") {
    void releaseEphemeralPairingClient(openedEphemeral, ephemeralClientsRef);
    return;
  }
  void cancelEngineDevicePairing(
    activeClient,
    outcome.pairing.pairingId,
  ).finally(() => {
    void releaseEphemeralPairingClient(openedEphemeral, ephemeralClientsRef);
  });
}

async function startOrCancelPairing(input: {
  readonly anyAccount: boolean;
  readonly detectDeviceDescriptor: ReturnType<typeof useDetectDeviceDescriptor>;
  readonly dispatch: Dispatch<PairThisDeviceEvent>;
  readonly engineClient: EngineClient | null;
  readonly ephemeralClientsRef: EphemeralClientsRef;
  readonly hostConfig: ReturnType<typeof useOptionalAppHostConfig>;
  readonly isCancelled: () => boolean;
  readonly pairingClientByIdRef: PairingClientsRef;
  readonly startRequest: symbol;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  const {
    detectDeviceDescriptor,
    dispatch,
    ephemeralClientsRef,
    hostConfig,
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
  const { openedEphemeral } = resolved;
  const activeClient = requireEngineClient(resolved.activeClient);
  const outcome = await startEngineDevicePairing(
    activeClient,
    descriptor,
    hostConfig
      ? {
          // Someone who is signed in pairs to switch to another account.
          any: input.anyAccount || tearleads.session.isAuthenticated,
          apiBaseUrl: hostConfig.apiBaseUrl,
          tearleads,
        }
      : undefined,
  );
  if (isCancelled()) {
    cancelStartedPairingAfterAbort({
      activeClient,
      ephemeralClientsRef,
      openedEphemeral,
      outcome,
    });
    return;
  }
  if (outcome.status === "started") {
    pairingClientByIdRef.current.set(outcome.pairing.pairingId, activeClient);
  } else {
    await releaseEphemeralPairingClient(openedEphemeral, ephemeralClientsRef);
  }
  dispatchStartOutcome(outcome, startRequest, dispatch);
}

export function useStartPairingEffect(
  state: PairThisDeviceState,
  dispatch: Dispatch<PairThisDeviceEvent>,
  pairingClientByIdRef: PairingClientsRef,
  ephemeralClientsRef: EphemeralClientsRef,
) {
  const tearleads = useTearleads();
  const engineClient = useIdentityEngineClient();
  const hostConfig = useOptionalAppHostConfig();
  const engineClientRef = useRef(engineClient);
  engineClientRef.current = engineClient;
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  const startRequest = state.status === "starting" ? state.request : null;
  const anyAccount = state.status === "starting" && state.anyAccount === true;

  useEffect(() => {
    if (startRequest === null) return;
    let cancelled = false;
    startOrCancelPairing({
      anyAccount,
      detectDeviceDescriptor,
      dispatch,
      engineClient: engineClientRef.current,
      ephemeralClientsRef,
      hostConfig,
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
    anyAccount,
    detectDeviceDescriptor,
    dispatch,
    ephemeralClientsRef,
    hostConfig,
    pairingClientByIdRef,
    startRequest,
    tearleads,
  ]);
}
