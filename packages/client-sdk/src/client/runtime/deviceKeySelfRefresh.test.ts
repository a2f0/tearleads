import { expect, test } from "bun:test";
import {
  deriveUserEncryptionKeyPair,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import {
  createUser,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import {
  deriveUserEncryptionSecretKeys,
  unwrapDekWithSecretKeys,
} from "../../data/shared/unwrapSecretKeys";
import { removeUserDevice } from "../session/deviceManagement";
import {
  type DeviceEncryptionKeyScope,
  InstallDeviceKeyHolder,
} from "../session/installDevice";
import type { Database } from "./database";
import { createUserEncryptionKeyHydrator } from "./deviceKeyHydration";

function readyDatabase(execSql: NonNullable<Database["execSql"]>): Database {
  return {
    execSql,
    id: "db-1",
    status: "ready",
  } as unknown as Database;
}

test("unwrapDekWithSecretKeys refreshes a surviving device's epoch keys mid-session on unwrap miss", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("unwrap-refresh-laptop");
    const tablet = await user.install("unwrap-refresh-tablet");
    const phone = await user.install("unwrap-refresh-phone");
    await laptop.enroll();
    await tablet.enroll();
    await phone.enroll();
    await laptop.enroll();

    const phoneHeld = await phone.held();
    const tabletHeld = await tablet.held();
    if (!phoneHeld || !tabletHeld) throw new Error("expected enrolled devices");

    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-tablet",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.keepOnlyFor({ authToken: "token-1", rootFingerprint }, scope);
    createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(tablet.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(tabletHeld.keyEpochSecrets),
      scope,
    );
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);

    await removeUserDevice(laptop.input, phoneHeld.deviceId);
    const laptopAfter = await laptop.held();
    const epoch2Secret = laptopAfter?.keyEpochSecrets[1];
    if (!epoch2Secret) throw new Error("expected epoch 2 secret");
    const epoch2Kem = deriveUserEncryptionKeyPair(epoch2Secret);

    const dek = crypto.getRandomValues(new Uint8Array(32));
    const wrapped = await wrapDekForRecipients(dek, [epoch2Kem.publicKey]);

    const unwrapped = await unwrapDekWithSecretKeys(
      wrapped,
      deviceKeys.encryptionSecretKeysFor(scope),
    );
    expect(unwrapped).toEqual(dek);
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(2);
  } finally {
    user.close();
  }
});

test("syncChainProgress refuses a forked chain that breaks the stored checkpoint without wiping keys", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("fork-guard-laptop");
    await laptop.enroll();
    const held = await laptop.held();
    if (!held) throw new Error("expected enrolled laptop");

    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-fork",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.keepOnlyFor({ authToken: "token-1", rootFingerprint }, scope);
    deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(held.keyEpochSecrets),
      scope,
    );

    const progress = user.server.progress;
    if (!progress) throw new Error("expected server chain progress");
    const forkedProgress = {
      ...progress,
      devices: progress.devices.map((device) => ({
        ...device,
        removedVersion: 2,
      })),
      head: { ...progress.head, keyEpoch: 2, version: 2 },
      stateHashes: ["f".repeat(64), "e".repeat(64)],
    };

    const reported: Array<{ error: unknown; objectId: string | null }> = [];
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(laptop.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
      reportSecurityIncident: async (error, context) => {
        reported.push({ error, objectId: context.objectId });
      },
    });

    await hydrator.syncChainProgress(forkedProgress);

    expect(reported).toHaveLength(1);
    expect(reported[0]?.objectId).toBe(user.identity.userId);
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);
    const storedAfter = await laptop.held();
    expect(storedAfter?.status).toBe("enrolled");
    expect(storedAfter?.checkpoint).toEqual(held.checkpoint);
  } finally {
    user.close();
  }
});

test("scheduleDeferredEnrollmentRetry retries boundedly while online after a transient failure", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("deferred-retry-laptop");
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-deferred",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.keepOnlyFor({ authToken: "token-1", rootFingerprint }, scope);
    let attempts = 0;
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(laptop.input.execSql),
      deferredEnrollmentRetryDelaysMs: [5, 5],
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
      retryEnrollment: async (targetScope) => {
        attempts += 1;
        if (attempts === 1) return "unavailable";
        await laptop.enroll();
        const held = await laptop.held();
        if (!held) throw new Error("expected enrollment after retry");
        deviceKeys.adoptUserEncryptionKeys(
          deriveUserEncryptionSecretKeys(held.keyEpochSecrets),
          targetScope,
        );
        return "enrolled";
      },
    });

    hydrator.scheduleDeferredEnrollmentRetry(scope);
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(attempts).toBe(2);
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);
    hydrator.dispose();
  } finally {
    user.close();
  }
});

test("deferred enrollment retry ignores late completions from a superseded scope and deduplicates concurrent schedules", async () => {
  const {
    initialDeferredEnrollmentRetryState,
    transitionDeferredEnrollmentRetry,
  } = await import("./deferredEnrollmentRetryState");

  let state = initialDeferredEnrollmentRetryState();
  state = transitionDeferredEnrollmentRetry(state, {
    maxAttempts: 2,
    nextRequestId: 1,
    scopeKey: "scope-a",
    type: "schedule",
  });
  expect(state).toEqual({
    attempt: 1,
    requestId: 1,
    scopeKey: "scope-a",
    status: "waiting",
  });

  state = transitionDeferredEnrollmentRetry(state, {
    requestId: 1,
    type: "timer_fired",
  });
  expect(state.status).toBe("retrying");

  // Scheduling the same scope while retrying is a no-op (no parallel retry chain).
  const dupSchedule = transitionDeferredEnrollmentRetry(state, {
    maxAttempts: 2,
    nextRequestId: 2,
    scopeKey: "scope-a",
    type: "schedule",
  });
  expect(dupSchedule).toBe(state);

  // Switching to scope-b starts a fresh attempt budget with requestId 3.
  state = transitionDeferredEnrollmentRetry(state, {
    maxAttempts: 2,
    nextRequestId: 3,
    scopeKey: "scope-b",
    type: "schedule",
  });
  expect(state).toEqual({
    attempt: 1,
    requestId: 3,
    scopeKey: "scope-b",
    status: "waiting",
  });

  // Late completion from scope-a (requestId 1) does NOT disturb scope-b.
  const afterLate = transitionDeferredEnrollmentRetry(state, {
    maxAttempts: 2,
    nextRequestId: 4,
    requestId: 1,
    retryAgain: true,
    type: "retry_settled",
  });
  expect(afterLate).toBe(state);
});
