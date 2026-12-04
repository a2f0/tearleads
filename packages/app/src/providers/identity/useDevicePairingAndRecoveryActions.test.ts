import { expect, mock, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { renderHook } from "@testing-library/react";
import type { useTearleads } from "../sdk/TearleadsProvider";
import { useDevicePairingAndRecoveryActions } from "./useDevicePairingAndRecoveryActions";

test("rejects pairing and recovery when another transition is in flight without touching the database", async () => {
  const ensureIdentityDatabaseReady = mock(async () => undefined);
  const persistLocalIdentity = mock(async () => undefined);
  const setTransitionInFlight = mock(() => undefined);
  const finishPairing = mock(async () => ({
    deviceId: "d1",
    signingFingerprint: "a".repeat(64),
    status: "paired" as const,
    userId: "u1",
  }));
  const recoverWithSeedPhrase = mock(async () => ({
    deviceId: "d1",
    removedDeviceCount: 0,
    signingFingerprint: "a".repeat(64),
    status: "recovered" as const,
    userId: "u1",
  }));
  const tearleads = {
    devices: { finishPairing, recoverWithSeedPhrase },
    identity: { signingFingerprint: null as string | null },
  } as unknown as ReturnType<typeof useTearleads>;
  const transitionInFlightRef = { current: true };
  const generationInFlight = { current: false };
  const generationIdRef = { current: 1 };

  const { result } = renderHook(() =>
    useDevicePairingAndRecoveryActions({
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      persistLocalIdentity,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    }),
  );

  const paired = await result.current.completeDevicePairing(
    "pairing-1",
    "a".repeat(64),
  );
  expect(paired.status).toBe("unavailable");
  expect(ensureIdentityDatabaseReady).not.toHaveBeenCalled();
  expect(transitionInFlightRef.current).toBe(true);

  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x55),
  );
  const recovered = await result.current.recoverWithSeedPhrase(seedPhrase);
  expect(recovered.status).toBe("unavailable");
  expect(ensureIdentityDatabaseReady).not.toHaveBeenCalled();
  expect(transitionInFlightRef.current).toBe(true);
});

test("refuses active-identity mismatch before switching the database", async () => {
  const ensureIdentityDatabaseReady = mock(async () => undefined);
  const persistLocalIdentity = mock(async () => undefined);
  const setTransitionInFlight = mock(() => undefined);
  const tearleads = {
    devices: {
      finishPairing: mock(async () => ({
        reason: "unexpected",
        status: "unavailable" as const,
      })),
      recoverWithSeedPhrase: mock(async () => ({
        reason: "unexpected",
        status: "unavailable" as const,
      })),
    },
    identity: { signingFingerprint: "9".repeat(64) },
  } as unknown as ReturnType<typeof useTearleads>;
  const transitionInFlightRef = { current: false };
  const generationInFlight = { current: false };
  const generationIdRef = { current: 1 };

  const { result } = renderHook(() =>
    useDevicePairingAndRecoveryActions({
      ensureIdentityDatabaseReady,
      generationIdRef,
      generationInFlight,
      persistLocalIdentity,
      setTransitionInFlight,
      tearleads,
      transitionInFlightRef,
    }),
  );

  const paired = await result.current.completeDevicePairing(
    "pairing-1",
    "a".repeat(64),
  );
  expect(paired.status).toBe("unavailable");
  expect(ensureIdentityDatabaseReady).not.toHaveBeenCalled();
  expect(generationIdRef.current).toBe(1);

  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x55),
  );
  const recovered = await result.current.recoverWithSeedPhrase(seedPhrase);
  expect(recovered.status).toBe("unavailable");
  expect(ensureIdentityDatabaseReady).not.toHaveBeenCalled();
  expect(generationIdRef.current).toBe(1);
});
