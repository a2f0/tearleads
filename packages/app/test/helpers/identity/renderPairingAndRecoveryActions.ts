import { spyOn } from "bun:test";
import type {
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
} from "@tearleads/client-sdk";
import * as engineWorkflows from "@tearleads/client-sdk/engine-workflows";
import { renderHook } from "@testing-library/react";
import { useDevicePairingAndRecoveryActions } from "../../../src/providers/identity/useDevicePairingAndRecoveryActions";
import { AppHostConfigTestWrapper } from "../appHostConfigWrapper";
import { createMockEngineClient } from "../engine/mockEngineClient";
import { testEngineIdentityKeys } from "../engine/testEngineIdentityKeys";
import type { RestoreList } from "../undoAfterEach";

type ActionsInput = Parameters<typeof useDevicePairingAndRecoveryActions>[0];
type IdleInput = Pick<
  ActionsInput,
  | "clearDatabase"
  | "generationIdRef"
  | "generationInFlight"
  | "getEngineClient"
  | "localPersistence"
  | "onIdentitiesChanged"
  | "persistSessionBeforeIdentityTransition"
  | "setTransitionInFlight"
  | "transitionInFlightRef"
>;

/** The engine finishes every pairing so. */
export function stubFinishPairing(
  restores: RestoreList,
  finish: (
    pairingId: string,
    options?: FinishDevicePairingOptions,
  ) => Promise<FinishDevicePairingOutcome>,
) {
  const spy = spyOn(
    engineWorkflows,
    "finishEngineDevicePairing",
  ).mockImplementation((_client, _sdk, pairingId, _fingerprint, options) =>
    finish(pairingId, options),
  );
  restores.push(spy);
  return spy;
}

/**
 * The pairing and recovery actions of a host with a real engine for the keys,
 * where the identity's engine is open and no other identity change is under
 * way, unless `input` says so.
 */
export function renderPairingAndRecoveryActions(
  input: Omit<ActionsInput, "identityKeys" | keyof IdleInput> &
    Partial<IdleInput>,
) {
  const { client } = createMockEngineClient();
  const idle: IdleInput = {
    clearDatabase: () => undefined,
    generationIdRef: { current: 1 },
    generationInFlight: { current: false },
    getEngineClient: () => client,
    localPersistence: null,
    onIdentitiesChanged: () => undefined,
    persistSessionBeforeIdentityTransition: async () => undefined,
    setTransitionInFlight: () => undefined,
    transitionInFlightRef: { current: false },
  };
  return renderHook(
    () =>
      useDevicePairingAndRecoveryActions({
        ...idle,
        ...input,
        identityKeys: testEngineIdentityKeys,
      }),
    { wrapper: AppHostConfigTestWrapper },
  );
}
