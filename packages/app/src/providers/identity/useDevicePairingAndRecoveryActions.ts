import type {
  EngineIdentityKeys,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
} from "@tearleads/client-sdk";
import { runRustEngineSeedPhraseRecovery } from "@tearleads/client-sdk/engine-workflows";
import { validateIdentitySeedPhrase } from "@tearleads/crypto";
import { useCallback, useMemo } from "react";
import {
  completeRustEngineDevicePairing,
  type RustPairingHandoffProvider,
} from "../engine/enginePairingInitiator";
import { useDetectDeviceDescriptor } from "../host/useDetectDeviceDescriptor";
import {
  capturePreviousIdentity,
  clearPreviousIdentity,
  type PreviousPairingIdentity,
  rollbackPreviousIdentity,
} from "./identityPairingRollback";
import { useIdentitySwitchDependencies } from "./localIdentitySwitching";
import type { IdentitySwitchDependencies } from "./localIdentityTransition";

export interface CompleteDevicePairingOptions
  extends FinishDevicePairingOptions {
  /**
   * Optional public root identity + one-shot session handoff exported from an
   * ephemeral or previous-identity Rust pairing engine.
   */
  readonly rustPairingHandoff?: RustPairingHandoffProvider | undefined;
  /**
   * When true and another identity is currently active, persist its session and
   * transition cleanly to the paired account (keeping the previous identity in
   * the local registry and rolling back if completion fails or needs 2FA).
   */
  readonly switchActiveIdentity?: boolean | undefined;
}

interface DevicePairingActionsInput extends IdentitySwitchDependencies {
  readonly apiBaseUrl?: string | undefined;
  readonly persistLocalIdentity: () => Promise<void>;
  readonly rustEngineBacked?: boolean | undefined;
}

interface DevicePairingAndRecoveryActionsInput
  extends DevicePairingActionsInput {
  readonly identityKeys: EngineIdentityKeys;
}

async function finishPairingForActiveBackend(input: {
  readonly deps: DevicePairingActionsInput;
  readonly finishOptions: FinishDevicePairingOptions | undefined;
  readonly hadPreviousIdentity: boolean;
  readonly handoffPayload: Readonly<Record<string, unknown>> | null;
  readonly options?: CompleteDevicePairingOptions | undefined;
  readonly pairingId: string;
  readonly signingFingerprint: string;
}): Promise<FinishDevicePairingOutcome> {
  const { deps, finishOptions, pairingId, signingFingerprint } = input;
  const runRustCompletion = () =>
    completeRustEngineDevicePairing({
      apiBaseUrl: deps.apiBaseUrl,
      clearDatabase: deps.clearDatabase,
      ensureIdentityDatabaseReady: deps.ensureIdentityDatabaseReady,
      finishOptions,
      getEngineClient: deps.getEngineClient,
      hadPreviousIdentity: input.hadPreviousIdentity,
      handoffPayload: input.handoffPayload,
      pairingId,
      rootIdentity: input.options?.rustPairingHandoff?.rootIdentity,
      signingFingerprint,
      tearleads: deps.tearleads,
    });
  if (deps.rustEngineBacked) {
    return runRustCompletion();
  }
  await deps.ensureIdentityDatabaseReady(signingFingerprint);
  const activeEngineClient = deps.getEngineClient?.(signingFingerprint) ?? null;
  return activeEngineClient
    ? runRustCompletion()
    : deps.tearleads.devices.finishPairing(pairingId, finishOptions);
}

async function runCompleteDevicePairing(input: {
  readonly deps: DevicePairingActionsInput;
  readonly options?: CompleteDevicePairingOptions | undefined;
  readonly pairingId: string;
  readonly previousSigningFingerprint: string | null;
  readonly signingFingerprint: string;
}): Promise<FinishDevicePairingOutcome> {
  const { deps, options, pairingId, previousSigningFingerprint } = input;
  const generationId = deps.generationIdRef.current + 1;
  deps.generationIdRef.current = generationId;
  deps.transitionInFlightRef.current = true;
  deps.setTransitionInFlight(true);
  let previous: PreviousPairingIdentity | null = null;
  const restore = () =>
    previous
      ? rollbackPreviousIdentity({ ...deps, generationId, previous })
      : Promise.resolve();
  try {
    // Export any Rust pairing session handoff BEFORE clearing the previous
    // identity's engine so an identity-switch pairing retains its session.
    const handoffPayload =
      deps.rustEngineBacked && options?.rustPairingHandoff
        ? await options.rustPairingHandoff.takeHandoff()
        : null;
    if (previousSigningFingerprint !== null) {
      previous = await capturePreviousIdentity({
        ...deps,
        generationId,
        previousSigningFingerprint,
      });
      await clearPreviousIdentity(deps);
    }
    const finishOptions: FinishDevicePairingOptions | undefined =
      options?.twoFactor ? { twoFactor: options.twoFactor } : undefined;
    const outcome = await finishPairingForActiveBackend({
      deps,
      finishOptions,
      hadPreviousIdentity: previousSigningFingerprint !== null,
      handoffPayload,
      options,
      pairingId,
      signingFingerprint: input.signingFingerprint,
    });
    if (outcome.status === "paired") {
      await deps.persistLocalIdentity().catch((error: unknown) => {
        deps.tearleads.logError(
          "Failed to persist paired local identity",
          error,
        );
      });
      return outcome;
    }
    await restore();
    return outcome;
  } catch (error: unknown) {
    await restore();
    throw error;
  } finally {
    deps.transitionInFlightRef.current = false;
    deps.setTransitionInFlight(false);
  }
}

/** One object for as long as nothing in it changes, as for a switch. */
function useDevicePairingDependencies(
  input: DevicePairingActionsInput,
): DevicePairingActionsInput {
  const dependencies = useIdentitySwitchDependencies(input);
  const { apiBaseUrl, persistLocalIdentity, rustEngineBacked } = input;
  return useMemo(
    () => ({
      ...dependencies,
      apiBaseUrl,
      persistLocalIdentity,
      rustEngineBacked,
    }),
    [apiBaseUrl, dependencies, persistLocalIdentity, rustEngineBacked],
  );
}

function isIdentityChangeInFlight(deps: DevicePairingActionsInput): boolean {
  return deps.generationInFlight.current || deps.transitionInFlightRef.current;
}

function useCompleteDevicePairingAction(deps: DevicePairingActionsInput) {
  return useCallback(
    async (
      pairingId: string,
      signingFingerprint: string,
      options?: CompleteDevicePairingOptions,
    ): Promise<FinishDevicePairingOutcome> => {
      if (isIdentityChangeInFlight(deps)) {
        return {
          reason: "Another identity change is already in progress.",
          status: "unavailable",
        };
      }
      const currentFingerprint = deps.tearleads.identity.signingFingerprint;
      const switching =
        currentFingerprint !== null &&
        currentFingerprint !== signingFingerprint;
      if (switching && !options?.switchActiveIdentity) {
        return {
          reason:
            "Clear or switch away from the active identity before pairing another account.",
          status: "unavailable",
        };
      }
      return runCompleteDevicePairing({
        deps,
        options,
        pairingId,
        previousSigningFingerprint: switching ? currentFingerprint : null,
        signingFingerprint,
      });
    },
    [deps],
  );
}

async function runSeedPhraseRecovery(input: {
  readonly deps: DevicePairingActionsInput;
  readonly detectDeviceDescriptor: ReturnType<typeof useDetectDeviceDescriptor>;
  readonly identityKeys: EngineIdentityKeys;
  readonly options?: RecoverWithSeedPhraseOptions | undefined;
  readonly seedPhrase: string;
}): Promise<RecoverWithSeedPhraseOutcome> {
  const { deps, options, seedPhrase } = input;
  const { tearleads } = deps;
  const rootIdentity = await input.identityKeys.derivePublic(seedPhrase);
  const fingerprint = rootIdentity.signingFingerprint;
  const currentFingerprint = tearleads.identity.signingFingerprint;
  if (currentFingerprint !== null && currentFingerprint !== fingerprint) {
    return {
      reason:
        "Clear or switch away from the active identity before recovering another account.",
      status: "unavailable",
    };
  }
  deps.generationIdRef.current += 1;
  const recoveryOptions: RecoverWithSeedPhraseOptions = {
    ...options,
    // An explicit null records no descriptor; only an omitted one is detected.
    descriptor:
      options?.descriptor !== undefined
        ? options.descriptor
        : await input.detectDeviceDescriptor(),
  };
  let outcome: RecoverWithSeedPhraseOutcome;
  if (deps.rustEngineBacked) {
    outcome = await runRustEngineSeedPhraseRecovery({
      apiBaseUrl: deps.apiBaseUrl,
      clearDatabase: deps.clearDatabase,
      ensureIdentityDatabaseReady: deps.ensureIdentityDatabaseReady,
      getEngineClient: deps.getEngineClient,
      options: recoveryOptions,
      rootIdentity,
      seedPhrase,
      tearleads,
    });
  } else {
    await deps.ensureIdentityDatabaseReady(fingerprint);
    outcome = await tearleads.devices.recoverWithSeedPhrase(
      seedPhrase,
      recoveryOptions,
    );
  }
  if (outcome.status === "recovered") {
    await deps.persistLocalIdentity().catch((error: unknown) => {
      tearleads.logError("Failed to persist recovered local identity", error);
    });
  }
  return outcome;
}

function useRecoverWithSeedPhraseAction(
  deps: DevicePairingActionsInput,
  identityKeys: EngineIdentityKeys,
) {
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  return useCallback(
    async (
      seedPhrase: string,
      options?: RecoverWithSeedPhraseOptions,
    ): Promise<RecoverWithSeedPhraseOutcome> => {
      if (!validateIdentitySeedPhrase(seedPhrase)) {
        return { status: "invalid_seed_phrase" };
      }
      if (isIdentityChangeInFlight(deps)) {
        return {
          reason: "Another identity change is already in progress.",
          status: "unavailable",
        };
      }
      deps.transitionInFlightRef.current = true;
      deps.setTransitionInFlight(true);
      try {
        return await runSeedPhraseRecovery({
          deps,
          detectDeviceDescriptor,
          identityKeys,
          options,
          seedPhrase,
        });
      } finally {
        deps.transitionInFlightRef.current = false;
        deps.setTransitionInFlight(false);
      }
    },
    [deps, detectDeviceDescriptor, identityKeys],
  );
}

export function useDevicePairingAndRecoveryActions(
  input: DevicePairingAndRecoveryActionsInput,
) {
  const deps = useDevicePairingDependencies(input);
  const completeDevicePairing = useCompleteDevicePairingAction(deps);
  const recoverWithSeedPhrase = useRecoverWithSeedPhraseAction(
    deps,
    input.identityKeys,
  );
  return { completeDevicePairing, recoverWithSeedPhrase };
}
