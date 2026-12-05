import type {
  FinishDevicePairingOptions,
  FinishDevicePairingOutcome,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
} from "@tearleads/client-sdk";
import {
  generateIdentityKeyPairsFromSeedPhrase,
  toFingerprint,
  validateIdentitySeedPhrase,
} from "@tearleads/crypto";
import { type MutableRefObject, useCallback } from "react";
import { useDetectDeviceDescriptor } from "../host/useDetectDeviceDescriptor";
import type { useTearleads } from "../sdk/TearleadsProvider";

interface DevicePairingAndRecoveryActionsInput {
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly generationIdRef: MutableRefObject<number>;
  readonly generationInFlight: MutableRefObject<boolean>;
  readonly persistLocalIdentity: () => Promise<void>;
  readonly setTransitionInFlight: (inFlight: boolean) => void;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly transitionInFlightRef: MutableRefObject<boolean>;
}

function useCompleteDevicePairingAction(
  input: DevicePairingAndRecoveryActionsInput,
) {
  const {
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    persistLocalIdentity,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = input;
  return useCallback(
    async (
      pairingId: string,
      signingFingerprint: string,
      options?: FinishDevicePairingOptions,
    ): Promise<FinishDevicePairingOutcome> => {
      if (generationInFlight.current || transitionInFlightRef.current) {
        return {
          reason: "Another identity change is already in progress.",
          status: "unavailable",
        };
      }
      const currentFingerprint = tearleads.identity.signingFingerprint;
      if (
        currentFingerprint !== null &&
        currentFingerprint !== signingFingerprint
      ) {
        return {
          reason:
            "Clear or switch away from the active identity before pairing another account.",
          status: "unavailable",
        };
      }
      generationIdRef.current += 1;
      transitionInFlightRef.current = true;
      setTransitionInFlight(true);
      try {
        await ensureIdentityDatabaseReady(signingFingerprint);
        const outcome = await tearleads.devices.finishPairing(
          pairingId,
          options,
        );
        if (outcome.status === "paired") {
          await persistLocalIdentity().catch((error: unknown) => {
            tearleads.logError(
              "Failed to persist paired local identity",
              error,
            );
          });
        }
        return outcome;
      } finally {
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      persistLocalIdentity,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );
}

function useRecoverWithSeedPhraseAction(
  input: DevicePairingAndRecoveryActionsInput,
) {
  const {
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    persistLocalIdentity,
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
        const derived =
          await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
        let fingerprint: string;
        try {
          fingerprint = await toFingerprint(
            derived.signingKeyPair.signingPublicKey,
          );
        } finally {
          derived.signingKeyPair.signingPrivateKey.fill(0);
          derived.encapsulationKeyPair.secretKey.fill(0);
        }
        const currentFingerprint = tearleads.identity.signingFingerprint;
        if (currentFingerprint !== null && currentFingerprint !== fingerprint) {
          return {
            reason:
              "Clear or switch away from the active identity before recovering another account.",
            status: "unavailable",
          };
        }
        generationIdRef.current += 1;
        await ensureIdentityDatabaseReady(fingerprint);
        const outcome = await tearleads.devices.recoverWithSeedPhrase(
          seedPhrase,
          {
            ...options,
            // An explicit null records no descriptor; only an omitted one
            // is detected.
            descriptor:
              options?.descriptor !== undefined
                ? options.descriptor
                : await detectDeviceDescriptor(),
          },
        );
        if (outcome.status === "recovered") {
          await persistLocalIdentity().catch((error: unknown) => {
            tearleads.logError(
              "Failed to persist recovered local identity",
              error,
            );
          });
        }
        return outcome;
      } finally {
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      detectDeviceDescriptor,
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      persistLocalIdentity,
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
