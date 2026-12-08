import { expect, mock, test } from "bun:test";
import { TwoFactorLoginError } from "@tearleads/client-sdk";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { renderHook } from "@testing-library/react";
import type { useTearleads } from "../sdk/TearleadsProvider";
import type { LocalIdentityRepository } from "./localIdentityRegistry";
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
  const { result } = renderHook(() =>
    useDevicePairingAndRecoveryActions({
      ensureIdentityDatabaseReady: async () => undefined,
      generationIdRef: { current: 1 },
      generationInFlight: { current: false },
      persistLocalIdentity: async () => undefined,
      setTransitionInFlight: () => undefined,
      tearleads,
      transitionInFlightRef: { current: false },
    }),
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

test("switchActiveIdentity persists the current identity, transitions cleanly, and strips the app-only option", async () => {
  const order: string[] = [];
  const oldFingerprint = "1".repeat(64);
  const newFingerprint = "2".repeat(64);
  const previousKeyPackage = {
    createdAt: "2026-12-04T00:00:00.000Z",
    format: "tearleads.identity-key-package" as const,
    rootRecoveryPublicKey: "rk",
    rootSigningPublicKey: "sk",
    signingFingerprint: oldFingerprint,
    version: 2 as const,
  };
  let liveFingerprint: string | null = oldFingerprint;
  const finishOptionsSeen: unknown[] = [];
  const tearleads = {
    devices: {
      finishPairing: mock(async (pairingId: string, options?: unknown) => {
        order.push(`finish:${pairingId}`);
        finishOptionsSeen.push(options);
        expect(liveFingerprint).toBeNull();
        liveFingerprint = newFingerprint;
        return {
          deviceId: "dev-new",
          signingFingerprint: newFingerprint,
          status: "paired" as const,
          userId: "u-new",
        };
      }),
    },
    dispose: mock(() => {
      order.push("dispose");
    }),
    events: {
      clear: mock(() => {
        order.push("events.clear");
      }),
    },
    identity: {
      exportKeyPackage: mock(async () => {
        order.push("export-prev");
        return previousKeyPackage;
      }),
      setKeyPairs: mock(async () => {
        order.push("clear-keys");
        liveFingerprint = null;
      }),
      get signingFingerprint() {
        return liveFingerprint;
      },
    },
    logError: mock(() => undefined),
    session: {
      setContext: mock(() => {
        order.push("session.clear");
      }),
      snapshot: {
        authToken: "old-token",
        containerId: "c-old",
        defaultOrganizationId: "org-old",
        isAuthenticated: true,
        isRoot: false,
        organizationId: "org-old",
        rootAcknowledgments: [],
        twoFactorDeviceToken: null,
        userId: "u-old",
      },
    },
  } as unknown as ReturnType<typeof useTearleads>;
  const localPersistence = {
    upsert: mock(async () => {
      order.push("registry.upsert-prev");
      return [
        {
          addedAt: previousKeyPackage.createdAt,
          signingFingerprint: oldFingerprint,
        },
      ];
    }),
  } as unknown as LocalIdentityRepository;
  const onIdentitiesChanged = mock(() => undefined);

  const { result } = renderHook(() =>
    useDevicePairingAndRecoveryActions({
      clearDatabase: () => {
        order.push("clear-db");
      },
      ensureIdentityDatabaseReady: async (fp) => {
        order.push(`db:${fp}`);
      },
      generationIdRef: { current: 1 },
      generationInFlight: { current: false },
      localPersistence,
      onIdentitiesChanged,
      persistLocalIdentity: async () => {
        order.push("persist-new");
      },
      persistSessionBeforeIdentityTransition: async () => {
        order.push("persist-prev-session");
      },
      setTransitionInFlight: (inFlight) => {
        order.push(`transition:${inFlight}`);
      },
      tearleads,
      transitionInFlightRef: { current: false },
    }),
  );

  const outcome = await result.current.completeDevicePairing(
    "pairing-switch",
    newFingerprint,
    { switchActiveIdentity: true },
  );
  expect(outcome).toMatchObject({
    deviceId: "dev-new",
    signingFingerprint: newFingerprint,
    status: "paired",
  });
  expect(finishOptionsSeen).toEqual([undefined]);
  expect(order).toEqual([
    "transition:true",
    "export-prev",
    "persist-prev-session",
    "registry.upsert-prev",
    "dispose",
    "events.clear",
    "session.clear",
    "clear-db",
    "clear-keys",
    `db:${newFingerprint}`,
    "finish:pairing-switch",
    "persist-new",
    "transition:false",
  ]);
  expect(onIdentitiesChanged).toHaveBeenCalledTimes(1);
});

test("switchActiveIdentity rolls back to the previous identity and session on TwoFactorLoginError or unavailable outcome", async () => {
  const oldFingerprint = "3".repeat(64);
  const newFingerprint = "4".repeat(64);
  const previousKeyPackage = {
    createdAt: "2026-12-04T00:00:00.000Z",
    format: "tearleads.identity-key-package" as const,
    rootRecoveryPublicKey: "rk",
    rootSigningPublicKey: "sk",
    signingFingerprint: oldFingerprint,
    version: 2 as const,
  };
  let liveFingerprint: string | null = oldFingerprint;
  const restoredSessions: unknown[] = [];
  let mode: "two-factor" | "unavailable" = "two-factor";
  const tearleads = {
    devices: {
      finishPairing: mock(async () => {
        if (mode === "two-factor") {
          throw new TwoFactorLoginError("two_factor_required");
        }
        return { reason: "network lost", status: "unavailable" as const };
      }),
    },
    dispose: mock(() => undefined),
    events: { clear: mock(() => undefined) },
    identity: {
      exportKeyPackage: mock(async () => previousKeyPackage),
      importKeyPackage: mock(async () => {
        liveFingerprint = oldFingerprint;
      }),
      setKeyPairs: mock(async () => {
        liveFingerprint = null;
      }),
      get signingFingerprint() {
        return liveFingerprint;
      },
    },
    logError: mock(() => undefined),
    session: {
      setContext: mock((ctx: unknown) => {
        restoredSessions.push(ctx);
      }),
      snapshot: {
        authToken: "old-token",
        containerId: "c-old",
        defaultOrganizationId: "org-old",
        isAuthenticated: true,
        isRoot: false,
        organizationId: "org-old",
        rootAcknowledgments: [],
        twoFactorDeviceToken: null,
        userId: "u-old",
      },
    },
  } as unknown as ReturnType<typeof useTearleads>;
  const setActive = mock(async () => [
    {
      addedAt: previousKeyPackage.createdAt,
      signingFingerprint: oldFingerprint,
    },
  ]);
  const localPersistence = {
    setActive,
    upsert: mock(async () => [
      {
        addedAt: previousKeyPackage.createdAt,
        signingFingerprint: oldFingerprint,
      },
    ]),
  } as unknown as LocalIdentityRepository;
  const readyDbs: string[] = [];

  const { result } = renderHook(() =>
    useDevicePairingAndRecoveryActions({
      clearDatabase: () => undefined,
      ensureIdentityDatabaseReady: async (fp) => {
        readyDbs.push(fp);
      },
      generationIdRef: { current: 1 },
      generationInFlight: { current: false },
      localPersistence,
      onIdentitiesChanged: () => undefined,
      persistLocalIdentity: async () => undefined,
      persistSessionBeforeIdentityTransition: async () => undefined,
      setTransitionInFlight: () => undefined,
      tearleads,
      transitionInFlightRef: { current: false },
    }),
  );

  await expect(
    result.current.completeDevicePairing("pairing-2fa", newFingerprint, {
      switchActiveIdentity: true,
    }),
  ).rejects.toBeInstanceOf(TwoFactorLoginError);
  expect(liveFingerprint).toBe(oldFingerprint);
  expect(readyDbs).toEqual([newFingerprint, oldFingerprint]);
  expect(setActive).toHaveBeenCalledWith(oldFingerprint);
  expect(restoredSessions.at(-1)).toMatchObject({
    authToken: "old-token",
    isAuthenticated: true,
    userId: "u-old",
  });

  mode = "unavailable";
  readyDbs.length = 0;
  const unavailable = await result.current.completeDevicePairing(
    "pairing-unavail",
    newFingerprint,
    { switchActiveIdentity: true },
  );
  expect(unavailable).toEqual({
    reason: "network lost",
    status: "unavailable",
  });
  expect(liveFingerprint).toBe(oldFingerprint);
  expect(readyDbs).toEqual([newFingerprint, oldFingerprint]);
});
