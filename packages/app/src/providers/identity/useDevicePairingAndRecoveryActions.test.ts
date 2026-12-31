import { expect, mock, test } from "bun:test";
import { createIdentitySeedPhraseFromEntropy } from "@tearleads/crypto";
import { renderPairingAndRecoveryActions } from "../../../test/helpers/identity/renderPairingAndRecoveryActions";
import type { useTearleads } from "../sdk/TearleadsProvider";

const SEED_PHRASE_55 = createIdentitySeedPhraseFromEntropy(
  new Uint8Array(32).fill(0x55),
);

function renderGuardActions(options: {
  readonly signingFingerprint: string | null;
  readonly transitionInFlight: boolean;
}) {
  const ensureIdentityDatabaseReady = mock(async () => undefined);
  const persistLocalIdentity = mock(async () => undefined);
  const setTransitionInFlight = mock(() => undefined);
  const transitionInFlightRef = { current: options.transitionInFlight };
  const generationIdRef = { current: 1 };
  const tearleads = {
    devices: {
      finishPairing: mock(async () => ({
        deviceId: "d1",
        signingFingerprint: "a".repeat(64),
        status: "paired" as const,
        userId: "u1",
      })),
      recoverWithSeedPhrase: mock(async () => ({
        deviceId: "d1",
        removedDeviceCount: 0,
        signingFingerprint: "a".repeat(64),
        status: "recovered" as const,
        userId: "u1",
      })),
    },
    identity: { signingFingerprint: options.signingFingerprint },
  } as unknown as ReturnType<typeof useTearleads>;

  const { result } = renderPairingAndRecoveryActions({
    ensureIdentityDatabaseReady,
    generationIdRef,
    persistLocalIdentity,
    setTransitionInFlight,
    tearleads,
    transitionInFlightRef,
  });

  return {
    actions: result.current,
    ensureIdentityDatabaseReady,
    generationIdRef,
    transitionInFlightRef,
  };
}

async function expectBothActionsRefused(
  harness: ReturnType<typeof renderGuardActions>,
  assertUnchanged: () => void,
) {
  const paired = await harness.actions.completeDevicePairing(
    "pairing-1",
    "a".repeat(64),
  );
  expect(paired.status).toBe("unavailable");
  expect(harness.ensureIdentityDatabaseReady).not.toHaveBeenCalled();
  assertUnchanged();

  const recovered = await harness.actions.recoverWithSeedPhrase(SEED_PHRASE_55);
  expect(recovered.status).toBe("unavailable");
  expect(harness.ensureIdentityDatabaseReady).not.toHaveBeenCalled();
  assertUnchanged();
}

test("rejects pairing and recovery when another transition is in flight without touching the database", async () => {
  const harness = renderGuardActions({
    signingFingerprint: null,
    transitionInFlight: true,
  });
  await expectBothActionsRefused(harness, () => {
    expect(harness.transitionInFlightRef.current).toBe(true);
  });
});

test("refuses active-identity mismatch before switching the database", async () => {
  const harness = renderGuardActions({
    signingFingerprint: "9".repeat(64),
    transitionInFlight: false,
  });
  await expectBothActionsRefused(harness, () => {
    expect(harness.generationIdRef.current).toBe(1);
  });
});

test("runs database preparation, SDK completion, and local persistence in order on success", async () => {
  const order: string[] = [];
  const targetFingerprint = "a".repeat(64);
  const tearleads = {
    devices: {
      finishPairing: mock(async (pairingId: string) => {
        order.push(`finish:${pairingId}`);
        return {
          deviceId: "d1",
          signingFingerprint: targetFingerprint,
          status: "paired" as const,
          userId: "u1",
        };
      }),
      recoverWithSeedPhrase: mock(async () => {
        order.push("recover");
        return {
          deviceId: "d2",
          removedDeviceCount: 1,
          signingFingerprint: targetFingerprint,
          status: "recovered" as const,
          userId: "u1",
        };
      }),
    },
    identity: { signingFingerprint: null as string | null },
    logError: mock(() => undefined),
  } as unknown as ReturnType<typeof useTearleads>;
  const transitionInFlightRef = { current: false };
  const generationIdRef = { current: 1 };

  const { result } = renderPairingAndRecoveryActions({
    ensureIdentityDatabaseReady: mock(async (fp: string) => {
      order.push(`db:${fp}`);
    }),
    generationIdRef,
    persistLocalIdentity: mock(async () => {
      order.push("persist");
    }),
    setTransitionInFlight: mock((inFlight: boolean) => {
      order.push(`transition:${inFlight}`);
    }),
    tearleads,
    transitionInFlightRef,
  });

  const paired = await result.current.completeDevicePairing(
    "pairing-1",
    targetFingerprint,
  );
  expect(paired).toMatchObject({ deviceId: "d1", status: "paired" });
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
  const recovered = await result.current.recoverWithSeedPhrase(SEED_PHRASE_55);
  expect(recovered).toMatchObject({ deviceId: "d2", status: "recovered" });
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
  const { result } = renderPairingAndRecoveryActions({
    ensureIdentityDatabaseReady: async () => undefined,
    persistLocalIdentity: async () => undefined,
    tearleads,
  });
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
