import { expect, mock, test } from "bun:test";
import { TwoFactorLoginError } from "@tearleads/client-sdk";
import {
  renderPairingAndRecoveryActions,
  stubFinishPairing,
} from "../../../test/helpers/identity/renderPairingAndRecoveryActions";
import { createMockPairingSwitchTearleads } from "../../../test/helpers/providers/identityTestFixtures";
import { undoAfterEach } from "../../../test/helpers/undoAfterEach";
import type { LocalIdentityRepository } from "./localIdentityRegistry";

const restores = undoAfterEach();

test("switchActiveIdentity persists the current identity, transitions cleanly, and strips the app-only option", async () => {
  const order: string[] = [];
  const oldFingerprint = "1".repeat(64);
  const newFingerprint = "2".repeat(64);
  const finishOptionsSeen: unknown[] = [];
  stubFinishPairing(restores, async (pairingId, options) => {
    order.push(`finish:${pairingId}`);
    finishOptionsSeen.push(options);
    expect(mockSdk.getLiveFingerprint()).toBeNull();
    mockSdk.setLiveFingerprint(newFingerprint);
    return {
      deviceId: "dev-new",
      signingFingerprint: newFingerprint,
      status: "paired",
      userId: "u-new",
    };
  });
  const mockSdk = createMockPairingSwitchTearleads({
    oldFingerprint,
    onDispose: () => order.push("dispose"),
    onEventsClear: () => order.push("events.clear"),
    onExport: () => order.push("export-prev"),
    onSetContext: () => order.push("session.clear"),
    onSetKeyPairs: () => {
      order.push("clear-keys");
    },
  });
  const localPersistence = {
    upsert: mock(async () => {
      order.push("registry.upsert-prev");
      return [
        {
          addedAt: mockSdk.previousKeyPackage.createdAt,
          signingFingerprint: oldFingerprint,
        },
      ];
    }),
  } as unknown as LocalIdentityRepository;
  const onIdentitiesChanged = mock(() => undefined);

  const { result } = renderPairingAndRecoveryActions({
    clearDatabase: () => {
      order.push("clear-db");
    },
    ensureIdentityDatabaseReady: async (fp) => {
      order.push(`db:${fp}`);
    },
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
    tearleads: mockSdk.tearleads,
  });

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
  let mode: "two-factor" | "unavailable" = "two-factor";
  stubFinishPairing(restores, async () => {
    if (mode === "two-factor") {
      throw new TwoFactorLoginError("two_factor_required");
    }
    return { reason: "network lost", status: "unavailable" };
  });
  const mockSdk = createMockPairingSwitchTearleads({ oldFingerprint });
  const listed = [
    {
      addedAt: mockSdk.previousKeyPackage.createdAt,
      signingFingerprint: oldFingerprint,
    },
  ];
  const setActive = mock(async () => listed);
  const localPersistence = {
    setActive,
    upsert: mock(async () => listed),
  } as unknown as LocalIdentityRepository;
  const readyDbs: string[] = [];

  const { result } = renderPairingAndRecoveryActions({
    clearDatabase: () => readyDbs.push("cleared"),
    ensureIdentityDatabaseReady: async (fp) => {
      readyDbs.push(fp);
    },
    localPersistence,
    onIdentitiesChanged: () => undefined,
    persistLocalIdentity: async () => undefined,
    persistSessionBeforeIdentityTransition: async () => undefined,
    tearleads: mockSdk.tearleads,
  });

  await expect(
    result.current.completeDevicePairing("pairing-2fa", newFingerprint, {
      switchActiveIdentity: true,
    }),
  ).rejects.toBeInstanceOf(TwoFactorLoginError);
  expect(mockSdk.getLiveFingerprint()).toBe(oldFingerprint);
  // The new account's database is closed before the previous one opens again.
  expect(readyDbs).toEqual([
    "cleared",
    newFingerprint,
    "cleared",
    oldFingerprint,
  ]);
  expect(setActive).toHaveBeenCalledWith(oldFingerprint);
  expect(mockSdk.restoredSessions.at(-1)).toMatchObject({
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
  expect(mockSdk.getLiveFingerprint()).toBe(oldFingerprint);
  // The new account's database is closed before the previous one opens again.
  expect(readyDbs).toEqual([
    "cleared",
    newFingerprint,
    "cleared",
    oldFingerprint,
  ]);
});

test("switchActiveIdentity restores the previous identity if clearing keys fails mid-teardown", async () => {
  const oldFingerprint = "5".repeat(64);
  const newFingerprint = "6".repeat(64);
  let setKeyPairsCalls = 0;
  const readyDbs: string[] = [];
  const finish = stubFinishPairing(restores, async () => ({
    reason: "unexpected",
    status: "unavailable",
  }));
  const mockSdk = createMockPairingSwitchTearleads({
    oldFingerprint,
    onSetKeyPairs: () => {
      setKeyPairsCalls += 1;
      if (setKeyPairsCalls === 1) {
        throw new Error("Key clear failed");
      }
    },
  });

  const { result } = renderPairingAndRecoveryActions({
    clearDatabase: () => undefined,
    ensureIdentityDatabaseReady: async (fp) => {
      readyDbs.push(fp);
    },
    persistLocalIdentity: async () => undefined,
    persistSessionBeforeIdentityTransition: async () => undefined,
    tearleads: mockSdk.tearleads,
  });

  await expect(
    result.current.completeDevicePairing("pairing-clear-fail", newFingerprint, {
      switchActiveIdentity: true,
    }),
  ).rejects.toThrow("Key clear failed");
  expect(finish).not.toHaveBeenCalled();
  expect(mockSdk.getLiveFingerprint()).toBe(oldFingerprint);
  expect(readyDbs).toEqual([oldFingerprint]);
  expect(mockSdk.restoredSessions.at(-1)).toMatchObject({
    authToken: "old-token",
    isAuthenticated: true,
    userId: "u-old",
  });
});

test("a switch that can't store the previous session leaves that identity alone", async () => {
  const oldFingerprint = "7".repeat(64);
  const cleared = mock(() => undefined);
  const mockSdk = createMockPairingSwitchTearleads({
    oldFingerprint,
    onSetKeyPairs: cleared,
  });
  const { result } = renderPairingAndRecoveryActions({
    clearDatabase: cleared,
    ensureIdentityDatabaseReady: async () => cleared(),
    persistLocalIdentity: async () => undefined,
    persistSessionBeforeIdentityTransition: async () => {
      throw new Error("Session not stored");
    },
    tearleads: mockSdk.tearleads,
  });

  await expect(
    result.current.completeDevicePairing("pairing-1", "8".repeat(64), {
      switchActiveIdentity: true,
    }),
  ).rejects.toThrow("Session not stored");
  expect(mockSdk.getLiveFingerprint()).toBe(oldFingerprint);
  expect(cleared).not.toHaveBeenCalled();
});

test("a rollback stops as soon as a newer identity change has started", async () => {
  const generationIdRef = { current: 1 };
  let clears = 0;
  stubFinishPairing(restores, async () => ({
    reason: "",
    status: "unavailable",
  }));
  const mockSdk = createMockPairingSwitchTearleads({
    oldFingerprint: "7".repeat(64),
    onSetKeyPairs: () => {
      clears += 1;
      if (clears === 2) generationIdRef.current += 1;
    },
  });
  const { result } = renderPairingAndRecoveryActions({
    ensureIdentityDatabaseReady: async () => undefined,
    generationIdRef,
    persistLocalIdentity: async () => undefined,
    tearleads: mockSdk.tearleads,
  });

  await result.current.completeDevicePairing("pairing-1", "8".repeat(64), {
    switchActiveIdentity: true,
  });
  expect(clears).toBe(2);
  expect(mockSdk.getLiveFingerprint()).toBeNull();
  expect(mockSdk.tearleads.identity.importKeyPackage).not.toHaveBeenCalled();
});
