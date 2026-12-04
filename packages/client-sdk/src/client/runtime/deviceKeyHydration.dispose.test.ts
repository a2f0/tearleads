import { expect, test } from "bun:test";
import { toFingerprint } from "@tearleads/crypto";
import {
  createUser,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { removeUserDevice } from "../session/deviceManagement";
import {
  type DeviceEncryptionKeyScope,
  InstallDeviceKeyHolder,
} from "../session/installDevice";
import type { Database } from "./database";
import { createUserEncryptionKeyHydrator } from "./deviceKeyHydration";
import type { InternalRuntime } from "./workflowRuntime";

function readyDatabase(execSql: NonNullable<Database["execSql"]>): Database {
  return {
    execSql,
    id: "db-dispose",
    status: "ready",
  } as unknown as Database;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 15));
}

test("dispose drops an in-flight hydrate without re-adopting keys or running rotations", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("dispose-hydrate");
    await laptop.enroll();
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-dispose",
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
    deviceKeys.keepOnlyFor({ authToken: "token-1", rootFingerprint }, scope);
    let runtimeReads = 0;
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(gatedExecSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      getRuntime: () => {
        runtimeReads += 1;
        return {} as InternalRuntime;
      },
      identityTrustDomain,
    });

    hydrator.hydrate(scope);
    deviceKeys.dispose();
    hydrator.dispose();
    gate.resolve();
    await flushMicrotasks();

    expect(deviceKeys.encryptionSecretKeysFor(scope)).toEqual([]);
    expect(runtimeReads).toBe(0);
  } finally {
    user.close();
  }
});

test("dispose drops an in-flight syncChainProgress without adopting keys or scheduling rotation", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("dispose-sync-laptop");
    const tablet = await user.install("dispose-sync-tablet");
    const phone = await user.install("dispose-sync-phone");
    await laptop.enroll();
    await tablet.enroll();
    await phone.enroll();
    await laptop.enroll();
    const phoneHeld = await phone.held();
    if (!phoneHeld) throw new Error("expected enrolled phone");
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-dispose",
      rootFingerprint,
      userId: user.identity.userId,
    };
    await removeUserDevice(laptop.input, phoneHeld.deviceId);
    const progress = user.server.progress;
    if (!progress) throw new Error("expected server chain progress");

    const gate = Promise.withResolvers<void>();
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.keepOnlyFor({ authToken: "token-1", rootFingerprint }, scope);
    let runtimeReads = 0;
    const hydrator = createUserEncryptionKeyHydrator({
      api: {
        getUserDeviceKeysResult: async (options) => {
          await gate.promise;
          return user.server.api.getUserDeviceKeysResult(options);
        },
      },
      currentScope: () => scope,
      database: readyDatabase(tablet.input.execSql),
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      getRuntime: () => {
        runtimeReads += 1;
        return {} as InternalRuntime;
      },
      identityTrustDomain,
    });

    const syncing = hydrator.syncChainProgress(progress);
    await flushMicrotasks();
    deviceKeys.dispose();
    hydrator.dispose();
    gate.resolve();
    await syncing;

    expect(deviceKeys.encryptionSecretKeysFor(scope)).toEqual([]);
    expect(runtimeReads).toBe(0);
  } finally {
    user.close();
  }
});

test("deferred retry that collides with an online retry still reschedules on failure", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("collide-retry");
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-dispose",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const firstAttemptGate = Promise.withResolvers<void>();
    let attempts = 0;
    const deviceKeys = new InstallDeviceKeyHolder();
    deviceKeys.keepOnlyFor({ authToken: "token-1", rootFingerprint }, scope);
    const hydrator = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDatabase(laptop.input.execSql),
      deferredEnrollmentRetryDelaysMs: [20, 20],
      deviceKeys,
      getIdentity: () => ({
        encapsulationKeyPair: laptop.input.rootRecoveryKeyPair,
        signingKeyPair: laptop.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
      retryEnrollment: async () => {
        attempts += 1;
        if (attempts === 1) {
          await firstAttemptGate.promise;
          return "unavailable";
        }
        return "enrolled";
      },
    });

    hydrator.hydrate(scope);
    await flushMicrotasks();
    // Simulate online event starting retryEnrollment right before the first
    // deferred timer fires at 20ms.
    hydrator.retryUnenrolled(scope);
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(attempts).toBe(1);
    firstAttemptGate.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(attempts).toBe(2);
    hydrator.dispose();
  } finally {
    user.close();
  }
});

test("reusing deviceKeys and hydrator after dispose hydrates a new identity scope", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("reuse-after-dispose");
    await laptop.enroll();
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-reuse",
      rootFingerprint,
      userId: user.identity.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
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
    });

    // Simulate prepareForIdentityTransition(): dispose(), then activate a new
    // complete scope on the same Tearleads instance.
    deviceKeys.dispose();
    hydrator.dispose();
    deviceKeys.keepOnlyFor({ authToken: "token-2", rootFingerprint }, scope);
    hydrator.hydrate(scope);
    await flushMicrotasks();

    expect(deviceKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);
    hydrator.dispose();
  } finally {
    user.close();
  }
});
