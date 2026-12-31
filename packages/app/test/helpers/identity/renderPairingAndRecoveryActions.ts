import { renderHook } from "@testing-library/react";
import { useDevicePairingAndRecoveryActions } from "../../../src/providers/identity/useDevicePairingAndRecoveryActions";
import { AppHostConfigTestWrapper } from "../appHostConfigWrapper";
import { testEngineIdentityKeys } from "../engine/testEngineIdentityKeys";

type ActionsInput = Parameters<typeof useDevicePairingAndRecoveryActions>[0];
type IdleInput = Pick<
  ActionsInput,
  | "generationIdRef"
  | "generationInFlight"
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
    generationIdRef: { current: 1 },
    generationInFlight: { current: false },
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
