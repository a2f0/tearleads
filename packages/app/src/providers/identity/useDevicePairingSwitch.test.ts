import { expect, mock, test } from "bun:test";
import { TwoFactorLoginError } from "@tearleads/client-sdk";
import { renderHook } from "@testing-library/react";
import { AppHostConfigTestWrapper } from "../../../test/helpers/appHostConfigWrapper";
import type { useTearleads } from "../sdk/TearleadsProvider";
import type { LocalIdentityRepository } from "./localIdentityRegistry";
import { useDevicePairingAndRecoveryActions } from "./useDevicePairingAndRecoveryActions";

function createTestKeyPackage(signingFingerprint: string) {
  return {
    createdAt: "2026-12-04T00:00:00.000Z",
    format: "tearleads.identity-key-package" as const,
    rootRecoveryPublicKey: "rk",
    rootSigningPublicKey: "sk",
    signingFingerprint,
    version: 2 as const,
  };
}

function createTestSessionSnapshot() {
  return {
    authToken: "old-token",
    containerId: "c-old",
    defaultOrganizationId: "org-old",
    isAuthenticated: true,
    isRoot: false,
    organizationId: "org-old",
    rootAcknowledgments: [],
    twoFactorDeviceToken: null,
    userId: "u-old",
  };
}

test("switchActiveIdentity persists the current identity, transitions cleanly, and strips the app-only option", async () => {
  const order: string[] = [];
  const oldFingerprint = "1".repeat(64);
  const newFingerprint = "2".repeat(64);
  const previousKeyPackage = createTestKeyPackage(oldFingerprint);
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
      snapshot: createTestSessionSnapshot(),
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

  const { result } = renderHook(
    () =>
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
    { wrapper: AppHostConfigTestWrapper },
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
  const previousKeyPackage = createTestKeyPackage(oldFingerprint);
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
        return { signingFingerprint: oldFingerprint };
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
      snapshot: createTestSessionSnapshot(),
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

  const { result } = renderHook(
    () =>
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
    { wrapper: AppHostConfigTestWrapper },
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

test("switchActiveIdentity restores the previous identity if clearing keys fails mid-teardown", async () => {
  const oldFingerprint = "5".repeat(64);
  const newFingerprint = "6".repeat(64);
  const previousKeyPackage = createTestKeyPackage(oldFingerprint);
  let liveFingerprint: string | null = oldFingerprint;
  let setKeyPairsCalls = 0;
  const restoredSessions: unknown[] = [];
  const readyDbs: string[] = [];
  const tearleads = {
    devices: {
      finishPairing: mock(async () => ({
        reason: "unexpected",
        status: "unavailable" as const,
      })),
    },
    dispose: mock(() => undefined),
    events: { clear: mock(() => undefined) },
    identity: {
      exportKeyPackage: mock(async () => previousKeyPackage),
      importKeyPackage: mock(async () => {
        liveFingerprint = oldFingerprint;
        return { signingFingerprint: oldFingerprint };
      }),
      setKeyPairs: mock(async () => {
        setKeyPairsCalls += 1;
        liveFingerprint = null;
        if (setKeyPairsCalls === 1) {
          throw new Error("Key clear failed");
        }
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
      snapshot: createTestSessionSnapshot(),
    },
  } as unknown as ReturnType<typeof useTearleads>;

  const { result } = renderHook(
    () =>
      useDevicePairingAndRecoveryActions({
        clearDatabase: () => undefined,
        ensureIdentityDatabaseReady: async (fp) => {
          readyDbs.push(fp);
        },
        generationIdRef: { current: 1 },
        generationInFlight: { current: false },
        persistLocalIdentity: async () => undefined,
        persistSessionBeforeIdentityTransition: async () => undefined,
        setTransitionInFlight: () => undefined,
        tearleads,
        transitionInFlightRef: { current: false },
      }),
    { wrapper: AppHostConfigTestWrapper },
  );

  await expect(
    result.current.completeDevicePairing("pairing-clear-fail", newFingerprint, {
      switchActiveIdentity: true,
    }),
  ).rejects.toThrow("Key clear failed");
  expect(liveFingerprint).toBe(oldFingerprint);
  expect(readyDbs).toEqual([oldFingerprint]);
  expect(restoredSessions.at(-1)).toMatchObject({
    authToken: "old-token",
    isAuthenticated: true,
    userId: "u-old",
  });
});
