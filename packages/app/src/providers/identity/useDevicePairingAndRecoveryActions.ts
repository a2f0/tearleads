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
import type { useTearleads } from "../sdk/TearleadsProvider";

export function useDevicePairingAndRecoveryActions(input: {
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly persistLocalIdentity: () => Promise<void>;
  readonly setTransitionInFlight: (inFlight: boolean) => void;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly transitionInFlightRef: MutableRefObject<boolean>;
}) {
  const {
    ensureIdentityDatabaseReady,
    persistLocalIdentity,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  } = input;
  const completeDevicePairing = useCallback(
    async (
      pairingId: string,
      signingFingerprint: string,
      options?: FinishDevicePairingOptions,
    ): Promise<FinishDevicePairingOutcome> => {
      transitionInFlightRef.current = true;
      setTransitionInFlight(true);
      try {
        await ensureIdentityDatabaseReady(signingFingerprint);
        const outcome = await tearleads.devices.finishPairing(
          pairingId,
          options,
        );
        if (outcome.status === "paired") {
          await persistLocalIdentity();
        }
        return outcome;
      } finally {
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      ensureIdentityDatabaseReady,
      persistLocalIdentity,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );
  const recoverWithSeedPhrase = useCallback(
    async (
      seedPhrase: string,
      options?: RecoverWithSeedPhraseOptions,
    ): Promise<RecoverWithSeedPhraseOutcome> => {
      if (!validateIdentitySeedPhrase(seedPhrase)) {
        return { status: "invalid_seed_phrase" };
      }
      const derived = await generateIdentityKeyPairsFromSeedPhrase(seedPhrase);
      const fingerprint = await toFingerprint(
        derived.signingKeyPair.signingPublicKey,
      );
      derived.signingKeyPair.signingPrivateKey.fill(0);
      derived.encapsulationKeyPair.secretKey.fill(0);
      transitionInFlightRef.current = true;
      setTransitionInFlight(true);
      try {
        await ensureIdentityDatabaseReady(fingerprint);
        const outcome = await tearleads.devices.recoverWithSeedPhrase(
          seedPhrase,
          options,
        );
        if (outcome.status === "recovered") {
          await persistLocalIdentity();
        }
        return outcome;
      } finally {
        transitionInFlightRef.current = false;
        setTransitionInFlight(false);
      }
    },
    [
      ensureIdentityDatabaseReady,
      persistLocalIdentity,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    ],
  );
  return { completeDevicePairing, recoverWithSeedPhrase };
}
