import { expect, test } from "bun:test";
import { toFingerprint } from "@tearleads/crypto";
import {
  createUser,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import {
  deriveUserEncryptionSecretKeys,
  refreshUnwrapSecretKeys,
} from "../../data/shared/unwrapSecretKeys";
import { loadUserDeviceEnrollment } from "../../data/trustedUserIdentity";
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

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

test("hydrate before device enrollment is saved marks unenrolled and retries enrollment", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("hydrate-unenrolled");
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-1",
      rootFingerprint,
      userId: user.identity.userId,
    };
    let retried = 0;
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.keepOnlyFor({ authToken: "token-1", rootFingerprint }, scope);
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(laptop.input.execSql),
      deferredEnrollmentRetryDelaysMs: [25],
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
      retryEnrollment: async () => {
        retried += 1;
        return "enrolled";
      },
    });

    expect(deviceKeys.hasUserEncryptionKeysFor(scope)).toBe(false);
    hydrator.hydrate(scope);
    await flushMicrotasks();

    expect(deviceKeys.isUnenrolledFor(scope)).toBe(true);
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toEqual([]);
    expect(retried).toBe(0);

    // Restored online sessions automatically fire the scheduled deferred retry.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(retried).toBe(1);
    hydrator.dispose();
  } finally {
    user.close();
  }
});

test("hydrate drops its result when the active scope changes mid-flight", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("hydrate-scope-race");
    await laptop.enroll();
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const initialScope: DeviceEncryptionKeyScope = {
      databaseId: "db-1",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const nextScope: DeviceEncryptionKeyScope = {
      databaseId: "db-2",
      rootFingerprint,
      userId: user.identity.userId,
    };
    let activeScope = initialScope;
    const gate = Promise.withResolvers<void>();
    const delayedExecSql = (async (...args: unknown[]) => {
      await gate.promise;
      return (
        laptop.input.execSql as (...callArgs: unknown[]) => Promise<unknown>
      )(...args);
    }) as NonNullable<Database["execSql"]>;
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.keepOnlyFor(
      { authToken: "token-1", rootFingerprint },
      initialScope,
    );
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => activeScope,
      database: readyDatabase(delayedExecSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });

    hydrator.hydrate(initialScope);
    activeScope = nextScope;
    gate.resolve();
    await flushMicrotasks();

    expect(deviceKeys.hasUserEncryptionKeysFor(initialScope)).toBe(false);
    expect(deviceKeys.encryptionSecretKeysFor(initialScope)).toEqual([]);
  } finally {
    user.close();
  }
});

test("syncChainProgress marks a removed install as removed and clears its keys", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("sync-removed-laptop");
    const phone = await user.install("sync-removed-phone");
    await laptop.enroll();
    await phone.enroll();
    await laptop.enroll();

    const phoneHeld = await phone.held();
    if (!phoneHeld) throw new Error("expected enrolled phone");
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-phone",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(phoneHeld.keyEpochSecrets),
      scope,
    );
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);

    await expect(
      removeUserDevice(laptop.input, phoneHeld.deviceId),
    ).resolves.toMatchObject({ status: "removed", thisInstall: false });
    const progress = user.server.progress;
    if (!progress) throw new Error("expected server chain progress");

    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(phone.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: phone.input.rootRecoveryKeyPair,
        signingKeyPair: phone.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });

    await hydrator.syncChainProgress(progress);

    expect(deviceKeys.encryptionSecretKeysFor(scope)).toEqual([]);
    await expect(
      loadUserDeviceEnrollment(phone.input.execSql, {
        identityTrustDomain,
        userId: user.identity.userId,
      }),
    ).resolves.toMatchObject({
      deviceId: phoneHeld.deviceId,
      status: "removed",
    });
  } finally {
    user.close();
  }
});

test("syncChainProgress bails out when the server key head hash differs from the verified chain", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("sync-mismatch-laptop");
    const tablet = await user.install("sync-mismatch-tablet");
    const phone = await user.install("sync-mismatch-phone");
    await laptop.enroll();
    await tablet.enroll();
    await phone.enroll();
    await laptop.enroll();

    const phoneHeld = await phone.held();
    const tabletHeld = await tablet.held();
    if (!phoneHeld || !tabletHeld) throw new Error("expected enrolled devices");
    await removeUserDevice(laptop.input, phoneHeld.deviceId);
    const progress = user.server.progress;
    if (!progress) throw new Error("expected server chain progress");

    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-tablet",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(tabletHeld.keyEpochSecrets),
      scope,
    );

    const mismatchedApi: Pick<
      typeof user.server.api,
      "getUserDeviceKeysResult"
    > = {
      getUserDeviceKeysResult: async () => {
        const res = await user.server.api.getUserDeviceKeysResult();
        if (!res.ok) return res;
        return {
          ok: true,
          data: {
            ...res.data,
            head: { ...res.data.head, stateHash: "0".repeat(64) },
          },
        };
      },
    };

    const hydrator = createUserEncryptionKeyHydrator({
      api: mismatchedApi,
      currentScope: () => scope,
      database: readyDatabase(tablet.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });

    await hydrator.syncChainProgress(progress);

    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);
    const stored = await tablet.held();
    expect(stored?.keyEpochSecrets).toHaveLength(1);
  } finally {
    user.close();
  }
});

test("syncChainProgress recovers advanced epoch keys for a surviving device and drops the result if scope changes mid-flight", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("sync-recover-laptop");
    const tablet = await user.install("sync-recover-tablet");
    const phone = await user.install("sync-recover-phone");
    await laptop.enroll();
    await tablet.enroll();
    await phone.enroll();
    await laptop.enroll();

    const phoneHeld = await phone.held();
    const tabletHeld = await tablet.held();
    if (!phoneHeld || !tabletHeld) throw new Error("expected enrolled devices");
    await removeUserDevice(laptop.input, phoneHeld.deviceId);
    const progress = user.server.progress;
    if (!progress) throw new Error("expected server chain progress");

    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-tablet",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const otherScope: DeviceEncryptionKeyScope = {
      databaseId: "db-other",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(tabletHeld.keyEpochSecrets),
      scope,
    );

    // First verify scope-change cancellation drops the in-flight recovery.
    let activeScope = scope;
    const gate = Promise.withResolvers<void>();
    const gatedHydrator = createUserEncryptionKeyHydrator({
      api: {
        getUserDeviceKeysResult: async () => {
          await gate.promise;
          return user.server.api.getUserDeviceKeysResult();
        },
      },
      currentScope: () => activeScope,
      database: readyDatabase(tablet.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    const inFlight = gatedHydrator.syncChainProgress(progress);
    activeScope = otherScope;
    gate.resolve();
    await inFlight;
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);
    expect((await tablet.held())?.keyEpochSecrets).toHaveLength(1);

    // Then verify normal recovery adopts epoch 2 keys and persists them.
    activeScope = scope;
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => activeScope,
      database: readyDatabase(tablet.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    await hydrator.syncChainProgress(progress);
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(2);
    expect((await tablet.held())?.keyEpochSecrets).toHaveLength(2);
  } finally {
    user.close();
  }
});

test("dispose stops captured snapshot key refreshers from hitting the network", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("dispose-laptop");
    await laptop.enroll();
    const laptopHeld = await laptop.held();
    if (!laptopHeld) throw new Error("expected enrolled laptop");

    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-dispose",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    let chainCalls = 0;
    const hydrator = createUserEncryptionKeyHydrator({
      api: {
        getUserDeviceChainResult: async (...args) => {
          chainCalls += 1;
          return user.server.api.getUserDeviceChainResult(...args);
        },
        getUserDeviceKeysResult: () =>
          user.server.api.getUserDeviceKeysResult(),
      },
      currentScope: () => scope,
      database: readyDatabase(laptop.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    deviceKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(laptopHeld.keyEpochSecrets),
      scope,
    );
    const capturedKeys = deviceKeys.encryptionSecretKeysFor(scope);
    hydrator.dispose();

    await refreshUnwrapSecretKeys(capturedKeys);
    expect(chainCalls).toBe(0);
  } finally {
    user.close();
  }
});

test("stale hydration read finishing after newer epoch adoption or removal does not downgrade keys", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("race-laptop");
    await laptop.enroll();
    const laptopHeld = await laptop.held();
    if (!laptopHeld) throw new Error("expected enrolled laptop");

    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-race",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const gate = Promise.withResolvers<void>();
    const gatedExecSql = (async (...args: unknown[]) => {
      await gate.promise;
      return (
        laptop.input.execSql as (...callArgs: unknown[]) => Promise<unknown>
      )(...args);
    }) as NonNullable<Database["execSql"]>;
    const deviceKeys = new InstallDeviceKeyHolder();
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(gatedExecSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    // Hydration starts while DB holds epoch 1; before it resolves, live
    // enrollment adopts epoch 2 keys.
    hydrator.hydrate(scope);
    const epoch1Keys = deriveUserEncryptionSecretKeys(
      laptopHeld.keyEpochSecrets,
    );
    const epoch2Key = new Uint8Array(epoch1Keys[0] ?? []);
    epoch2Key[0] = (epoch2Key[0] ?? 0) ^ 0xff;
    deviceKeys.adoptUserEncryptionKeys([epoch2Key, ...epoch1Keys], scope);
    gate.resolve();
    await flushMicrotasks();

    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(2);
    expect(deviceKeys.encryptionSecretKeysFor(scope)[0]).toEqual(epoch2Key);
  } finally {
    user.close();
  }
});
