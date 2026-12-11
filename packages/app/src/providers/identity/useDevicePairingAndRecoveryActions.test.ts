import { expect, mock, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { renderHook } from "@testing-library/react";
import { AppHostConfigTestWrapper } from "../../../test/helpers/appHostConfigWrapper";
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

  const { result } = renderHook(
    () =>
      useDevicePairingAndRecoveryActions({
        ensureIdentityDatabaseReady,
        generationIdRef,
        generationInFlight,
        persistLocalIdentity,
        setTransitionInFlight,
        tearleads,
        transitionInFlightRef,
      }),
    { wrapper: AppHostConfigTestWrapper },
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

  const { result } = renderHook(
    () =>
      useDevicePairingAndRecoveryActions({
        ensureIdentityDatabaseReady,
        generationIdRef,
        generationInFlight,
        persistLocalIdentity,
        setTransitionInFlight,
        tearleads,
        transitionInFlightRef,
      }),
    { wrapper: AppHostConfigTestWrapper },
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

test("runs database preparation, SDK completion, and local persistence in order on success", async () => {
  const order: string[] = [];
  const targetFingerprint = "a".repeat(64);
  const ensureIdentityDatabaseReady = mock(async (fp: string) => {
    order.push(`db:${fp}`);
  });
  const persistLocalIdentity = mock(async () => {
    order.push("persist");
  });
  const setTransitionInFlight = mock((inFlight: boolean) => {
    order.push(`transition:${inFlight}`);
  });
  const finishPairing = mock(async (pairingId: string) => {
    order.push(`finish:${pairingId}`);
    return {
      deviceId: "d1",
      signingFingerprint: targetFingerprint,
      status: "paired" as const,
      userId: "u1",
    };
  });
  const recoverWithSeedPhrase = mock(async () => {
    order.push("recover");
    return {
      deviceId: "d2",
      removedDeviceCount: 1,
      signingFingerprint: targetFingerprint,
      status: "recovered" as const,
      userId: "u1",
    };
  });
  const tearleads = {
    devices: { finishPairing, recoverWithSeedPhrase },
    identity: { signingFingerprint: null as string | null },
    logError: mock(() => undefined),
  } as unknown as ReturnType<typeof useTearleads>;
  const transitionInFlightRef = { current: false };
  const generationInFlight = { current: false };
  const generationIdRef = { current: 1 };

  const { result } = renderHook(
    () =>
      useDevicePairingAndRecoveryActions({
        ensureIdentityDatabaseReady,
        generationIdRef,
        generationInFlight,
        persistLocalIdentity,
        setTransitionInFlight,
        tearleads,
        transitionInFlightRef,
      }),
    { wrapper: AppHostConfigTestWrapper },
  );

  const paired = await result.current.completeDevicePairing(
    "pairing-1",
    targetFingerprint,
  );
  expect(paired).toMatchObject({ status: "paired", deviceId: "d1" });
  expect(order).toEqual([
    "transition:true",
    `db:${targetFingerprint}`,
    "finish:pairing-1",
    "persist",
    "transition:false",
  ]);
  expect(transitionInFlightRef.current).toBe(false);
  expect(generationIdRef.current).toBe(2);

  order.length = 0;
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x55),
  );
  const recovered = await result.current.recoverWithSeedPhrase(seedPhrase);
  expect(recovered).toMatchObject({ status: "recovered", deviceId: "d2" });
  expect(order[0]).toBe("transition:true");
  expect(order[1]?.startsWith("db:")).toBe(true);
  expect(order.slice(2)).toEqual(["recover", "persist", "transition:false"]);
  expect(transitionInFlightRef.current).toBe(false);
  expect(generationIdRef.current).toBe(3);
});

test("recovery detects a descriptor only when none is given", async () => {
  const received: unknown[] = [];
  const tearleads = {
    devices: {
      recoverWithSeedPhrase: mock(
        async (_seed: string, options?: { descriptor?: unknown }) => {
          received.push(options?.descriptor);
          return { reason: "stop", status: "unavailable" as const };
        },
      ),
    },
    identity: { signingFingerprint: null as string | null },
  } as unknown as ReturnType<typeof useTearleads>;
  const { result } = renderHook(
    () =>
      useDevicePairingAndRecoveryActions({
        ensureIdentityDatabaseReady: async () => undefined,
        generationIdRef: { current: 1 },
        generationInFlight: { current: false },
        persistLocalIdentity: async () => undefined,
        setTransitionInFlight: () => undefined,
        tearleads,
        transitionInFlightRef: { current: false },
      }),
    { wrapper: AppHostConfigTestWrapper },
  );
  const seedPhrase = createIdentitySeedPhraseFromEntropy(
    new Uint8Array(32).fill(0x66),
  );

  await result.current.recoverWithSeedPhrase(seedPhrase, { descriptor: null });
  await result.current.recoverWithSeedPhrase(seedPhrase, {
    descriptor: { os: "Linux", platform: "cli" },
  });
  await result.current.recoverWithSeedPhrase(seedPhrase);
  expect(received).toEqual([
    null,
    { os: "Linux", platform: "cli" },
    expect.objectContaining({ platform: "web" }),
  ]);
});
