import { renderHook } from "@testing-library/react";
import { useDevicePairingAndRecoveryActions } from "../../../src/providers/identity/useDevicePairingAndRecoveryActions";
import { AppHostConfigTestWrapper } from "../appHostConfigWrapper";
import { testEngineIdentityKeys } from "../engine/testEngineIdentityKeys";

type ActionsInput = Parameters<typeof useDevicePairingAndRecoveryActions>[0];
type IdleInput = Pick<
  ActionsInput,
  | "clearDatabase"
  | "generationIdRef"
  | "generationInFlight"
  | "localPersistence"
  | "onIdentitiesChanged"
  | "persistSessionBeforeIdentityTransition"
  | "setTransitionInFlight"
  | "transitionInFlightRef"
>;

/**
 * The pairing and recovery actions of a host with a real engine for the keys,
 * where no other identity change is under way unless `input` says so.
 */
export function renderPairingAndRecoveryActions(
  input: Omit<ActionsInput, "identityKeys" | keyof IdleInput> &
    Partial<IdleInput>,
) {
  const idle: IdleInput = {
    clearDatabase: () => undefined,
    generationIdRef: { current: 1 },
    generationInFlight: { current: false },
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
