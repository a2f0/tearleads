import { expect, test } from "bun:test";
import { generateUserDeviceKeys, toFingerprint } from "@tearleads/crypto";
import {
  createUser,
  identityTrustDomain,
} from "../../../test/helpers/client/deviceEnrollmentFixtures";
import { deriveUserEncryptionSecretKeys } from "../../data/shared/unwrapSecretKeys";
import { isSameReadyDatabase } from "../../data/sqlite/availability/databaseUnavailable";
import { createExecSql } from "../../data/sqlite/sqlExec";
import { Database } from "../runtime/database";
import { createUserEncryptionKeyHydrator } from "../runtime/deviceKeyHydration";
import { Unavailable } from "./deviceChainRead";
import { removeUserDevice } from "./deviceManagement";
import { enrollRecoveredDeviceOnChain } from "./deviceRecoveryEnroll";
import {
  createInstallDeviceHooks,
  type DeviceEncryptionKeyScope,
  InstallDeviceKeyHolder,
  retryInstallEnrollment,
} from "./installDevice";
import { createSessionHarness } from "./session.testFixtures";

test("isSameReadyDatabase requires both status ready and the captured execSql", () => {
  const execA = createExecSql({ exec: async () => ({ rows: [] }) });
  const execB = createExecSql({ exec: async () => ({ rows: [] }) });
  const database = new Database({ execSql: execA, id: "db-1" });

  expect(isSameReadyDatabase(database, execA)).toBe(true);
  expect(isSameReadyDatabase(database, execB)).toBe(false);
  expect(isSameReadyDatabase(database, null)).toBe(false);

  for (const status of ["idle", "error", "terminated"] as const) {
    database.configure({ execSql: execA, id: "db-1", status });
    expect(isSameReadyDatabase(database, execA)).toBe(false);
  }
});

test("enrollDevice stops when database status leaves ready without replacing execSql", async () => {
  for (const failedStatus of ["error", "terminated"] as const) {
    const user = await createUser();
    try {
      const laptop = await user.install(`hooks-${failedStatus}`);
      const rootSigningKeyPair = laptop.input.rootSigningKeyPair;
      const rootRecoveryKeyPair = laptop.input.rootRecoveryKeyPair;
      if (!rootSigningKeyPair || !rootRecoveryKeyPair) {
        throw new Error("missing root keys");
      }
      const database = new Database({
        execSql: laptop.input.execSql,
        id: `hooks-${failedStatus}`,
      });
      const { session } = createSessionHarness({ database });
      let deferredCalls = 0;
      let keyUpdates = 0;
      const hooks = createInstallDeviceHooks({
        api: {
          ...user.server.api,
          getUserDeviceChainResult: async (chainUserId, afterVersion, opts) => {
            const page = await user.server.api.getUserDeviceChainResult(
              chainUserId,
              afterVersion,
              opts,
            );
            database.configure({
              execSql: laptop.input.execSql,
              id: `hooks-${failedStatus}`,
              status: failedStatus,
            });
            return page;
          },
        },
        boundUserId: async () => laptop.input.userId,
        database,
        identityTrustDomain,
        log: () => undefined,
        onEnrollmentDeferred: () => {
          deferredCalls += 1;
        },
        onUserEncryptionKeysChanged: () => {
          keyUpdates += 1;
        },
        session: () => session,
      });

      await hooks.enrollDevice({
        isCurrent: () => true,
        rootIdentity: {
          rootRecoveryPublicKey: rootRecoveryKeyPair.publicKey,
          rootSigningPublicKey: rootSigningKeyPair.signingPublicKey,
        },
        rootRecoveryKeyPair,
        rootSigningKeyPair,
        userId: laptop.input.userId,
      });

      expect(user.server.commits).toBe(0);
      expect(await laptop.stored()).toBeNull();
      expect(deferredCalls).toBe(0);
      expect(keyUpdates).toBe(0);
    } finally {
      user.close();
    }
  }
});

test("retryInstallEnrollment returns superseded when database status leaves ready with the same execSql", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("retry-status");
    const rootSigningKeyPair = laptop.input.rootSigningKeyPair;
    const rootRecoveryKeyPair = laptop.input.rootRecoveryKeyPair;
    if (!rootSigningKeyPair || !rootRecoveryKeyPair) {
      throw new Error("missing root keys");
    }
    const database = new Database({
      execSql: laptop.input.execSql,
      id: "retry-status",
    });
    const { identity, session } = createSessionHarness({ database });
    await identity.setKeyPairs({
      encapsulationKeyPair: rootRecoveryKeyPair,
      signingKeyPair: rootSigningKeyPair,
    });
    session.setContext({
      authToken: "token",
      defaultOrganizationId: "org-1",
      isAuthenticated: true,
      isRoot: false,
      organizationId: "org-1",
      signInRefusal: null,
      userId: laptop.input.userId,
    });

    const scope: DeviceEncryptionKeyScope = {
      databaseId: "retry-status",
      rootFingerprint: await toFingerprint(rootSigningKeyPair.signingPublicKey),
      userId: laptop.input.userId,
    };
    const deviceKeys = new InstallDeviceKeyHolder();
    let readyCalls = 0;

    const outcome = await retryInstallEnrollment({
      api: {
        ...user.server.api,
        getUserDeviceChainResult: async (chainUserId, afterVersion, opts) => {
          const page = await user.server.api.getUserDeviceChainResult(
            chainUserId,
            afterVersion,
            opts,
          );
          database.configure({
            execSql: laptop.input.execSql,
            id: "retry-status",
            status: "error",
          });
          return page;
        },
      },
      database,
      deviceKeys,
      identity,
      identityTrustDomain,
      onEnrolledKeysReady: () => {
        readyCalls += 1;
      },
      scope,
      session,
    });

    expect(outcome).toBe("superseded");
    expect(user.server.commits).toBe(0);
    expect(await laptop.stored()).toBeNull();
    expect(readyCalls).toBe(0);
    expect(deviceKeys.encryptionSecretKeysFor(scope)).toEqual([]);
  } finally {
    user.close();
  }
});

test("enrollRecoveredDeviceOnChain aborts before writing when database status leaves ready with the same execSql", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("recovery-status-existing");
    await laptop.enroll();
    const recovering = await user.install("recovery-status-target");
    const rootSigningKeyPair = recovering.input.rootSigningKeyPair;
    const rootRecoveryKeyPair = recovering.input.rootRecoveryKeyPair;
    if (!rootSigningKeyPair || !rootRecoveryKeyPair) {
      throw new Error("missing root keys");
    }
    const database = new Database({
      execSql: recovering.input.execSql,
      id: "recovery-status-target",
    });
    const commitsBefore = user.server.commits;

    const recoveryError = await enrollRecoveredDeviceOnChain({
      api: {
        ...user.server.api,
        getUserDeviceKeysResult: async (opts) => {
          const keys = await user.server.api.getUserDeviceKeysResult(opts);
          database.configure({
            execSql: recovering.input.execSql,
            id: "recovery-status-target",
            status: "terminated",
          });
          return keys;
        },
      },
      database,
      descriptor: null,
      execSql: recovering.input.execSql,
      identityTrustDomain,
      label: "Recovered",
      newDevice: generateUserDeviceKeys(),
      removeOtherDevices: false,
      rootRecoveryKeyPair,
      rootSigningKeyPair,
      userId: recovering.input.userId,
    }).catch((error: unknown) => error);
    expect(recoveryError).toBeInstanceOf(Unavailable);
    expect(recoveryError).toMatchObject({
      message: "local database changed during recovery",
    });

    expect(user.server.commits).toBe(commitsBefore);
    expect(await recovering.stored()).toBeNull();
  } finally {
    user.close();
  }
});

test("hydration drops in-flight reads when database status leaves ready with the same execSql", async () => {
  const user = await createUser();
  try {
    const tablet = await user.install("hydrate-status-tablet");
    await tablet.enroll();
    const rootFingerprint = await toFingerprint(
      user.identity.rootSigningPublicKey,
    );
    const scope: DeviceEncryptionKeyScope = {
      databaseId: "db-tablet",
      rootFingerprint,
      userId: user.identity.userId,
    };

    const readStarted = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    const readSettled = Promise.withResolvers<void>();
    const gatedExecSql = createExecSql({
      async exec({ sql, bind, rowMode }) {
        const isEnrollmentSelect =
          /select/i.test(sql) && /user_device_enrollments/i.test(sql);
        if (isEnrollmentSelect) {
          readStarted.resolve();
          await readGate.promise;
        }
        try {
          const rows = await tablet.input.execSql(
            sql,
            bind,
            rowMode ? { rowMode } : {},
          );
          return { rows };
        } finally {
          if (isEnrollmentSelect) readSettled.resolve();
        }
      },
    });
    const hydrateDb = new Database({ execSql: gatedExecSql, id: "db-tablet" });
    const hydrateKeys = new InstallDeviceKeyHolder();
    const hydrateRunner = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: hydrateDb,
      deviceKeys: hydrateKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    hydrateRunner.hydrate(scope);
    await readStarted.promise;
    hydrateDb.configure({
      execSql: gatedExecSql,
      id: "db-tablet",
      status: "error",
    });
    readGate.resolve();
    await readSettled.promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hydrateKeys.encryptionSecretKeysFor(scope)).toEqual([]);
    hydrateRunner.dispose();

    // Positive control: the exact same hydration flow populates keys when
    // status remains `ready`.
    const readySettled = Promise.withResolvers<void>();
    const readyDb = new Database({
      execSql: tablet.input.execSql,
      id: "db-tablet",
    });
    const readyKeys = new InstallDeviceKeyHolder();
    const unsubscribeReady = readyKeys.subscribe(() => {
      if (readyKeys.encryptionSecretKeysFor(scope).length > 0) {
        readySettled.resolve();
      }
    });
    const readyRunner = createUserEncryptionKeyHydrator({
      api: user.server.api,
      currentScope: () => scope,
      database: readyDb,
      deviceKeys: readyKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    try {
      readyRunner.hydrate(scope);
      await readySettled.promise;
      expect(readyKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);
    } finally {
      unsubscribeReady();
      readyRunner.dispose();
    }
  } finally {
    user.close();
  }
});

test("epoch recovery drops in-flight updates when database status leaves ready with the same execSql", async () => {
  const user = await createUser();
  try {
    const laptop = await user.install("epoch-status-laptop");
    const tablet = await user.install("epoch-status-tablet");
    const phone = await user.install("epoch-status-phone");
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

    await removeUserDevice(laptop.input, phoneHeld.deviceId);
    const progress = user.server.progress;
    if (!progress) throw new Error("expected server chain progress");
    const recoveryDb = new Database({
      execSql: tablet.input.execSql,
      id: "db-tablet",
    });
    const recoveryKeys = new InstallDeviceKeyHolder();
    recoveryKeys.adoptUserEncryptionKeys(
      deriveUserEncryptionSecretKeys(tabletHeld.keyEpochSecrets),
      scope,
    );
    const keysStarted = Promise.withResolvers<void>();
    const keysGate = Promise.withResolvers<void>();
    const recoveryHydrator = createUserEncryptionKeyHydrator({
      api: {
        getUserDeviceKeysResult: async () => {
          keysStarted.resolve();
          await keysGate.promise;
          return user.server.api.getUserDeviceKeysResult();
        },
      },
      currentScope: () => scope,
      database: recoveryDb,
      deviceKeys: recoveryKeys,
      getIdentity: () => ({
        encapsulationKeyPair: tablet.input.rootRecoveryKeyPair,
        signingKeyPair: tablet.input.rootSigningKeyPair,
      }),
      identityTrustDomain,
    });
    const inFlight = recoveryHydrator.syncChainProgress(progress);
    await keysStarted.promise;
    recoveryDb.configure({
      execSql: tablet.input.execSql,
      id: "db-tablet",
      status: "terminated",
    });
    keysGate.resolve();
    await inFlight;
    expect(recoveryKeys.encryptionSecretKeysFor(scope)).toHaveLength(1);
    expect((await tablet.held())?.keyEpochSecrets).toHaveLength(1);
    recoveryHydrator.dispose();
  } finally {
    user.close();
  }
});
