import type {
  EngineClient,
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  IdentityKeyPackage,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  RootPublicIdentity,
  Tearleads,
} from "@tearleads/client-sdk";
import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
  validateIdentitySeedPhrase,
} from "@tearleads/crypto";
import { type MutableRefObject, useCallback } from "react";
import {
  finishEngineDevicePairing,
  runRustEngineSeedPhraseRecovery,
} from "../engine/enginePairingAndDevices";
import { useDetectDeviceDescriptor } from "../host/useDetectDeviceDescriptor";
import type { useTearleads } from "../sdk/TearleadsProvider";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";
import type {
  LocalIdentityRepository,
  LocalIdentitySummary,
} from "./localIdentityRegistry";

export interface CompleteDevicePairingOptions
  extends FinishDevicePairingOptions {
  /**
   * When true and another identity is currently active, persist its session and
   * transition cleanly to the paired account (keeping the previous identity in
   * the local registry and rolling back if completion fails or needs 2FA).
   */
  readonly switchActiveIdentity?: boolean | undefined;
}

interface DevicePairingAndRecoveryActionsInput {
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

interface PreviousPairingIdentity {
  readonly keyPackage: IdentityKeyPackage;
  readonly session: Tearleads["session"]["snapshot"];
  readonly signingFingerprint: string;
}

function assertGenerationCurrent(
  generationIdRef: MutableRefObject<number>,
  generationId: number,
): void {
  if (generationIdRef.current !== generationId) {
    throw new Error("Identity transition was superseded.");
  }
}

async function capturePreviousIdentity(input: {
  readonly generationId: number;
  readonly generationIdRef: MutableRefObject<number>;
  readonly localPersistence: LocalIdentityRepository | null | undefined;
  readonly onIdentitiesChanged:
    | ((identities: readonly LocalIdentitySummary[]) => void)
    | undefined;
  readonly persistSessionBeforeIdentityTransition:
    | (() => Promise<void>)
    | undefined;
  readonly previousSigningFingerprint: string;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<PreviousPairingIdentity> {
  const keyPackage = await input.tearleads.identity.exportKeyPackage();
  assertGenerationCurrent(input.generationIdRef, input.generationId);
  if (keyPackage.signingFingerprint !== input.previousSigningFingerprint) {
    throw new Error(
      "Current identity fingerprint does not match its key package.",
    );
  }
  await input.persistSessionBeforeIdentityTransition?.();
  assertGenerationCurrent(input.generationIdRef, input.generationId);
  const session = { ...input.tearleads.session.snapshot };
  if (input.localPersistence) {
    const identities = await input.localPersistence.upsert(keyPackage);
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    input.onIdentitiesChanged?.(identities);
  }
  return {
    keyPackage,
    session,
    signingFingerprint: input.previousSigningFingerprint,
  };
}

async function clearPreviousIdentity(input: {
  readonly clearDatabase: (() => void) | undefined;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  prepareForIdentityTransition(input.tearleads);
  input.clearDatabase?.();
  await input.tearleads.identity.setKeyPairs({
    encapsulationKeyPair: null,
    signingKeyPair: null,
  });
}

async function rollbackPreviousIdentity(input: {
  readonly clearDatabase: (() => void) | undefined;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly generationId: number;
  readonly generationIdRef: MutableRefObject<number>;
  readonly localPersistence: LocalIdentityRepository | null | undefined;
  readonly onIdentitiesChanged:
    | ((identities: readonly LocalIdentitySummary[]) => void)
    | undefined;
  readonly previous: PreviousPairingIdentity;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): Promise<void> {
  if (input.generationIdRef.current !== input.generationId) {
    return;
  }
  try {
    prepareForIdentityTransition(input.tearleads);
    input.clearDatabase?.();
    await input.tearleads.identity.setKeyPairs({
      encapsulationKeyPair: null,
      signingKeyPair: null,
    });
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    const restored = await input.tearleads.identity.importKeyPackage(
      input.previous.keyPackage,
    );
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    if (
      restored &&
      restored.signingFingerprint !== input.previous.signingFingerprint
    ) {
      throw new Error("Identity fingerprint does not match its key package.");
    }
    await input.ensureIdentityDatabaseReady(input.previous.signingFingerprint);
    assertGenerationCurrent(input.generationIdRef, input.generationId);
    if (input.localPersistence) {
      const identities = await input.localPersistence.setActive(
        input.previous.signingFingerprint,
      );
      assertGenerationCurrent(input.generationIdRef, input.generationId);
      input.onIdentitiesChanged?.(identities);
    }
    input.tearleads.session.setContext(input.previous.session);
  } catch (rollbackError: unknown) {
    input.tearleads.logError(
      "Failed to restore previous identity after pairing",
      rollbackError,
    );
  }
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
    await deps.ensureIdentityDatabaseReady(input.signingFingerprint);
    const finishOptions: FinishDevicePairingOptions | undefined =
      options?.twoFactor ? { twoFactor: options.twoFactor } : undefined;
    const activeEngineClient =
      deps.getEngineClient?.(input.signingFingerprint) ?? null;
    if (deps.rustEngineBacked && !activeEngineClient) {
      await restore();
      return {
        reason:
          "Engine device pairing completion requires an open database for the paired identity.",
        status: "unavailable",
      };
    }
    const outcome = activeEngineClient
      ? await finishEngineDevicePairing(
          activeEngineClient,
          deps.tearleads,
          pairingId,
          input.signingFingerprint,
          finishOptions,
        )
      : await deps.tearleads.devices.finishPairing(pairingId, finishOptions);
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
