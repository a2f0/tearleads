import type {
  EngineClient,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  RootPublicIdentity,
} from "@tearleads/client-sdk";
import { runRustEngineSeedPhraseRecovery } from "@tearleads/client-sdk/engine-workflows";
import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
  validateIdentitySeedPhrase,
} from "@tearleads/crypto";
import { type MutableRefObject, useCallback } from "react";
import {
  completeRustEngineDevicePairing,
  type RustPairingHandoffProvider,
} from "../engine/enginePairingInitiator";
import { useDetectDeviceDescriptor } from "../host/useDetectDeviceDescriptor";
import type { useTearleads } from "../sdk/TearleadsProvider";
import {
  capturePreviousIdentity,
  clearPreviousIdentity,
  type PreviousPairingIdentity,
  rollbackPreviousIdentity,
} from "./identityPairingRollback";
import type {
  LocalIdentityRepository,
  LocalIdentitySummary,
} from "./localIdentityRegistry";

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

interface DevicePairingAndRecoveryActionsInput {
  readonly apiBaseUrl?: string | undefined;
  readonly clearDatabase?: (() => void) | undefined;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly generationIdRef: MutableRefObject<number>;
  readonly generationInFlight: MutableRefObject<boolean>;
  readonly getEngineClient?:
    | ((expectedSigningFingerprint?: string) => EngineClient | null)
    | undefined;
  readonly localPersistence?: LocalIdentityRepository | null | undefined;
  readonly onIdentitiesChanged?:
    | ((identities: readonly LocalIdentitySummary[]) => void)
    | undefined;
  readonly persistLocalIdentity: () => Promise<void>;
  readonly persistSessionBeforeIdentityTransition?:
    | (() => Promise<void>)
    | undefined;
  readonly rustEngineBacked?: boolean | undefined;
  readonly setTransitionInFlight: (inFlight: boolean) => void;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly transitionInFlightRef: MutableRefObject<boolean>;
}

async function finishPairingForActiveBackend(input: {
  readonly deps: DevicePairingAndRecoveryActionsInput;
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
  readonly deps: DevicePairingAndRecoveryActionsInput;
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
  let tornDown = false;
  const restore = () =>
    previous && tornDown
      ? rollbackPreviousIdentity({
          clearDatabase: deps.clearDatabase,
          ensureIdentityDatabaseReady: deps.ensureIdentityDatabaseReady,
          generationId,
          generationIdRef: deps.generationIdRef,
          localPersistence: deps.localPersistence,
          onIdentitiesChanged: deps.onIdentitiesChanged,
          previous,
          tearleads: deps.tearleads,
        })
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
        generationId,
        generationIdRef: deps.generationIdRef,
        localPersistence: deps.localPersistence,
        onIdentitiesChanged: deps.onIdentitiesChanged,
        persistSessionBeforeIdentityTransition:
          deps.persistSessionBeforeIdentityTransition,
        previousSigningFingerprint,
        tearleads: deps.tearleads,
      });
      tornDown = true;
      await clearPreviousIdentity({
        clearDatabase: deps.clearDatabase,
        tearleads: deps.tearleads,
      });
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

function useCompleteDevicePairingAction(
  input: DevicePairingAndRecoveryActionsInput,
) {
  const {
    apiBaseUrl,
    clearDatabase,
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    getEngineClient,
    localPersistence,
    onIdentitiesChanged,
    persistLocalIdentity,
    persistSessionBeforeIdentityTransition,
    rustEngineBacked,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = input;
  return useCallback(
    async (
      pairingId: string,
      signingFingerprint: string,
      options?: CompleteDevicePairingOptions,
    ): Promise<FinishDevicePairingOutcome> => {
      if (generationInFlight.current || transitionInFlightRef.current) {
        return {
          reason: "Another identity change is already in progress.",
          status: "unavailable",
        };
      }
      const currentFingerprint = tearleads.identity.signingFingerprint;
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
        deps: {
          apiBaseUrl,
          clearDatabase,
          ensureIdentityDatabaseReady,
          generationIdRef,
          generationInFlight,
          getEngineClient,
          localPersistence,
          onIdentitiesChanged,
          persistLocalIdentity,
          persistSessionBeforeIdentityTransition,
          rustEngineBacked,
          setTransitionInFlight,
          tearleads,
          transitionInFlightRef,
        },
        options,
        pairingId,
        previousSigningFingerprint: switching ? currentFingerprint : null,
        signingFingerprint,
      });
    },
    [
      apiBaseUrl,
      clearDatabase,
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      getEngineClient,
      localPersistence,
      onIdentitiesChanged,
      persistLocalIdentity,
      persistSessionBeforeIdentityTransition,
      rustEngineBacked,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );
}

async function deriveSeedPhraseRootIdentity(
  seedPhrase: string,
): Promise<RootPublicIdentity> {
  const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
  try {
    return {
      encapsulationPublicKey: new Uint8Array(
        derived.encapsulationKeyPair.publicKey,
      ),
      signingFingerprint: await toFingerprint(
        derived.signingKeyPair.signingPublicKey,
      ),
      signingPublicKey: new Uint8Array(derived.signingKeyPair.signingPublicKey),
    };
  } finally {
    derived.signingKeyPair.signingPrivateKey.fill(0);
    derived.encapsulationKeyPair.secretKey.fill(0);
  }
}

async function runSeedPhraseRecovery(input: {
  readonly clearDatabase?: (() => void) | undefined;
  readonly detectDeviceDescriptor: ReturnType<typeof useDetectDeviceDescriptor>;
  readonly ensureIdentityDatabaseReady: DevicePairingAndRecoveryActionsInput["ensureIdentityDatabaseReady"];
  readonly generationIdRef: DevicePairingAndRecoveryActionsInput["generationIdRef"];
  readonly getEngineClient: DevicePairingAndRecoveryActionsInput["getEngineClient"];
  readonly options?: RecoverWithSeedPhraseOptions | undefined;
  readonly persistLocalIdentity: DevicePairingAndRecoveryActionsInput["persistLocalIdentity"];
  readonly rustEngineBacked?: boolean | undefined;
  readonly seedPhrase: string;
  readonly tearleads: DevicePairingAndRecoveryActionsInput["tearleads"];
}): Promise<RecoverWithSeedPhraseOutcome> {
  const { options, seedPhrase, tearleads } = input;
  const rootIdentity = await deriveSeedPhraseRootIdentity(seedPhrase);
  const fingerprint = rootIdentity.signingFingerprint;
  const currentFingerprint = tearleads.identity.signingFingerprint;
  if (currentFingerprint !== null && currentFingerprint !== fingerprint) {
    return {
      reason:
        "Clear or switch away from the active identity before recovering another account.",
      status: "unavailable",
    };
  }
  input.generationIdRef.current += 1;
  const recoveryOptions: RecoverWithSeedPhraseOptions = {
    ...options,
    // An explicit null records no descriptor; only an omitted one is detected.
    descriptor:
      options?.descriptor !== undefined
        ? options.descriptor
        : await input.detectDeviceDescriptor(),
  };
  let outcome: RecoverWithSeedPhraseOutcome;
  if (input.rustEngineBacked) {
    outcome = await runRustEngineSeedPhraseRecovery({
      clearDatabase: input.clearDatabase,
      ensureIdentityDatabaseReady: input.ensureIdentityDatabaseReady,
      getEngineClient: input.getEngineClient,
      options: recoveryOptions,
      rootIdentity,
      seedPhrase,
      tearleads,
    });
  } else {
    await input.ensureIdentityDatabaseReady(fingerprint);
    outcome = await tearleads.devices.recoverWithSeedPhrase(
      seedPhrase,
      recoveryOptions,
    );
  }
  if (outcome.status === "recovered") {
    await input.persistLocalIdentity().catch((error: unknown) => {
      tearleads.logError("Failed to persist recovered local identity", error);
    });
  }
  return outcome;
}

function useRecoverWithSeedPhraseAction(
  input: DevicePairingAndRecoveryActionsInput,
) {
  const {
    clearDatabase,
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    getEngineClient,
    persistLocalIdentity,
    rustEngineBacked,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = input;
  const detectDeviceDescriptor = useDetectDeviceDescriptor();
  return useCallback(
    async (
      seedPhrase: string,
      options?: RecoverWithSeedPhraseOptions,
    ): Promise<RecoverWithSeedPhraseOutcome> => {
      if (!validateIdentitySeedPhrase(seedPhrase)) {
        return { status: "invalid_seed_phrase" };
      }
      if (generationInFlight.current || transitionInFlightRef.current) {
        return {
          reason: "Another identity change is already in progress.",
          status: "unavailable",
        };
      }
      transitionInFlightRef.current = true;
      setTransitionInFlight(true);
      try {
        return await runSeedPhraseRecovery({
          clearDatabase,
          detectDeviceDescriptor,
          ensureIdentityDatabaseReady,
          generationIdRef,
          getEngineClient,
          options,
          persistLocalIdentity,
          rustEngineBacked,
          seedPhrase,
          tearleads,
        });
      } finally {
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      clearDatabase,
      detectDeviceDescriptor,
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      getEngineClient,
      persistLocalIdentity,
      rustEngineBacked,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );
}

export function useDevicePairingAndRecoveryActions(
  input: DevicePairingAndRecoveryActionsInput,
) {
  const completeDevicePairing = useCompleteDevicePairingAction(input);
  const recoverWithSeedPhrase = useRecoverWithSeedPhraseAction(input);
  return { completeDevicePairing, recoverWithSeedPhrase };
}
