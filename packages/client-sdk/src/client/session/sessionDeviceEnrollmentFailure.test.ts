import { expect, test } from "bun:test";
import type { ApiClient } from "@tearleads/api-client";
import {
  authorUserDeviceState,
  computeUserDeviceStateHash,
  createUserKeyEpochSecret,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  KeyingVerificationError,
} from "@tearleads/crypto";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  quietLogger,
  setGeneratedIdentity,
} from "../../../test/helpers/data/clientTestSupport";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { createExecSql } from "../../data/sqlite/sqlExec";
import { LocalSchemaMigrationLockTimeoutError } from "../../data/sqlite/sqlSchema";
import { Tearleads } from "../../Tearleads";
import type { SecurityIncident } from "../securityIncidents";

const userId = "11111111-1111-4111-8111-111111111111";

/** A well-formed genesis for `userId`, signed by somebody else's root. */
async function foreignGenesis() {
  const signing = generateSigningSeedAndKeyPair();
  const device = generateUserDeviceKeys();
  const authored = await authorUserDeviceState({
    identity: {
      userId,
      rootSigningPublicKey: signing.signingPublicKey,
      rootRecoveryPublicKey: generateKemSeedAndKeyPair().publicKey,
    },
    progress: null,
    addDevices: [
      {
        deviceId: device.deviceId,
        signingPublicKey: device.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [createUserKeyEpochSecret()],
    signer: { kind: "root", signingPrivateKey: signing.signingPrivateKey },
    signedAt: new Date().toISOString(),
  });
  return authored.bundle.link;
}

const authenticatedLogin = {
  userId,
  organizationId: "org",
  rootContainerId: null,
  token: "token",
  wsTicket: "ticket",
  authenticated: true,
  isRoot: false,
} as const;

test("a device chain that fails verification is recorded as a security incident and does not fail the sign-in", async () => {
  const sqlite = await createTestExecSql("enrollment-failure");
  const errors: unknown[] = [];
  const reportedIncidents: SecurityIncident[] = [];
  const sdk = new Tearleads({
    apiBaseUrl: "https://api.example.test",
    database: { execSql: sqlite.execSql, id: "enrollment-failure" },
    blobStoreFactory: () => createMemoryBlobStore(),
    logger: {
      ...quietLogger,
      logError: (message, cause) => errors.push([message, cause]),
    },
    onSecurityIncident: (incident) => {
      reportedIncidents.push(incident);
    },
  });
  const api = Reflect.get(sdk, "apiClient") as ApiClient;
  const link = await foreignGenesis();
  api.authenticate = async () => ({ ...authenticatedLogin });
  api.getUserDeviceChainResult = async () => ({
    ok: true,
    data: {
      head: { userId, version: 1, stateHash: "a".repeat(64) },
      links: [link],
    },
  });
  try {
    await setGeneratedIdentity(sdk.identity);
    await expect(sdk.session.login()).resolves.toBe(true);

    expect(sdk.session.isAuthenticated).toBe(true);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toEqual([
      "Device enrollment failed",
      expect.any(KeyingVerificationError),
    ]);
    expect(reportedIncidents).toHaveLength(1);
    expect(reportedIncidents[0]).toMatchObject({
      code: "object_mismatch",
      objectId: userId,
      objectKind: "user",
      operation: "user.devices.enroll",
      organizationId: "org",
    });
    const persisted = await sdk.securityIncidents.list();
    expect(persisted).toHaveLength(1);
    expect(persisted?.[0]).toMatchObject({
      code: "object_mismatch",
      objectId: userId,
      objectKind: "user",
      operation: "user.devices.enroll",
      organizationId: "org",
    });
    expect(
      await sqlite.execSql("SELECT device_id FROM user_device_enrollments"),
    ).toEqual([]);
  } finally {
    sdk.dispose();
    sqlite.close();
  }
});

test("rollback and fork failures at enrollment are recorded as security incidents", async () => {
  const sqlite = await createTestExecSql("enrollment-rollback-fork");
  const reportedIncidents: SecurityIncident[] = [];
  const sdk = new Tearleads({
    apiBaseUrl: "https://api.example.test",
    database: { execSql: sqlite.execSql, id: "enrollment-rollback-fork" },
    blobStoreFactory: () => createMemoryBlobStore(),
    logger: quietLogger,
    onSecurityIncident: (incident) => {
      reportedIncidents.push(incident);
    },
  });
  const api = Reflect.get(sdk, "apiClient") as ApiClient;
  try {
    await setGeneratedIdentity(sdk.identity);
    const signing = sdk.identity.signingKeyPair;
    const kem = sdk.identity.encapsulationKeyPair;
    if (!signing || !kem) throw new Error("missing generated identity");

    let committedBundle:
      | Parameters<ApiClient["commitUserDeviceStateResult"]>[0]
      | null = null;

    api.authenticate = async () => ({
      ...authenticatedLogin,
      token: `token-${crypto.randomUUID()}`,
    });
    api.getUserDeviceChainResult = async () => ({
      ok: true,
      data: { head: null, links: [] },
    });
    api.commitUserDeviceStateResult = async (bundle) => {
      committedBundle = bundle;
      const stateHash = await computeUserDeviceStateHash(bundle.link.state);
      return {
        ok: true,
        data: { head: { stateHash, userId, version: 1 } },
      };
    };

    const identity = {
      userId,
      rootSigningPublicKey: signing.signingPublicKey,
      rootRecoveryPublicKey: kem.publicKey,
    };
    const forkDevice = generateUserDeviceKeys();
    const forkGenesis = await authorUserDeviceState({
      identity,
      progress: null,
      addDevices: [
        {
          deviceId: forkDevice.deviceId,
          signingPublicKey: forkDevice.signingKeyPair.signingPublicKey,
          encapsulationPublicKey: forkDevice.encapsulationKeyPair.publicKey,
          descriptor: null,
          label: null,
        },
      ],
      removeDeviceIds: [],
      keyEpochSecrets: [createUserKeyEpochSecret()],
      signer: { kind: "root", signingPrivateKey: signing.signingPrivateKey },
      signedAt: new Date().toISOString(),
    });
    const forkHead = {
      stateHash: forkGenesis.progress.stateHashes[0] ?? "",
      userId,
      version: 1,
    };

    // First sign-in commits v1 and checkpoints it locally.
    await expect(sdk.session.login()).resolves.toBe(true);
    expect(committedBundle).not.toBeNull();
    expect(reportedIncidents).toEqual([]);

    // Next sign-in sees a vanished chain -> rollback security incident.
    api.getUserDeviceChainResult = async () => ({
      ok: true,
      data: { head: null, links: [] },
    });
    await expect(sdk.session.login()).resolves.toBe(true);
    expect(reportedIncidents.map((incident) => incident.code)).toEqual([
      "rollback",
    ]);

    // Next sign-in sees a different valid genesis at version 1 -> equivocation.
    api.getUserDeviceChainResult = async () => ({
      ok: true,
      data: { head: forkHead, links: [forkGenesis.bundle.link] },
    });
    await expect(sdk.session.login()).resolves.toBe(true);
    expect(reportedIncidents.map((incident) => incident.code)).toEqual([
      "rollback",
      "equivocation",
    ]);

    const persisted = await sdk.securityIncidents.list();
    expect(persisted?.map((incident) => incident.code).sort()).toEqual([
      "equivocation",
      "rollback",
    ]);
  } finally {
    sdk.dispose();
    sqlite.close();
  }
});

test("a transient local SQLite lock during enrollment defers without logging an error or incident", async () => {
  const sqlite = await createTestExecSql("enrollment-local-lock");
  const errors: unknown[] = [];
  const logs: string[] = [];
  const reportedIncidents: SecurityIncident[] = [];
  let blockEnrollmentTable = false;
  const wrappedExecSql = createExecSql({
    async exec({ sql, bind, rowMode }) {
      if (blockEnrollmentTable && /user_device_enrollments/i.test(sql)) {
        throw new LocalSchemaMigrationLockTimeoutError(5_000);
      }
      const rows = await sqlite.execSql(sql, bind, rowMode ? { rowMode } : {});
      return { rows };
    },
  });
  const sdk = new Tearleads({
    apiBaseUrl: "https://api.example.test",
    database: { execSql: wrappedExecSql, id: "enrollment-local-lock" },
    blobStoreFactory: () => createMemoryBlobStore(),
    logger: {
      log: (message) => logs.push(message),
      logError: (message, cause) => errors.push([message, cause]),
    },
    onSecurityIncident: (incident) => {
      reportedIncidents.push(incident);
    },
  });
  const api = Reflect.get(sdk, "apiClient") as ApiClient;
  api.authenticate = async () => ({ ...authenticatedLogin });
  api.getUserDeviceChainResult = async () => ({
    ok: true,
    data: { head: null, links: [] },
  });
  try {
    await setGeneratedIdentity(sdk.identity);
    blockEnrollmentTable = true;
    await expect(sdk.session.login()).resolves.toBe(true);

    expect(sdk.session.isAuthenticated).toBe(true);
    expect(errors).toEqual([]);
    expect(reportedIncidents).toEqual([]);
    expect(
      logs.some((message) => message.startsWith("Device enrollment deferred:")),
    ).toBe(true);
    expect(await sdk.securityIncidents.list()).toEqual([]);
  } finally {
    sdk.dispose();
    sqlite.close();
  }
});
