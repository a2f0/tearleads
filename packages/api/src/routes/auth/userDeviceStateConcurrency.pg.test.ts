import { expect, test } from "bun:test";
import { db, getDefaultApiDatabaseKind } from "@tearleads/api-shared/postgres";
import {
  userDeviceStates,
  userDevices,
  users,
} from "@tearleads/api-shared/schema";
import {
  authorUserDeviceState,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  toFingerprint,
  type UserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { asc, eq } from "drizzle-orm";
import invariant from "invariant";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
  submitRegistration,
} from "../../../test/helpers/api";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  lockSigningKeyClaims,
  lockUserDeviceChain,
} from "../../workflows/auth/userDevices/store";

const concurrencyTimeoutMs = 30_000;

async function authorNextDeviceAdd(
  user: TestUser,
  deviceToAdd: UserDeviceKeys,
  signedAt: string,
) {
  const res = await fetchUserDeviceChain(user.userId, user.token);
  expect(res.status).toBe(200);
  const served = (await res.json()) as {
    readonly links: UserDeviceStateLink[];
  };
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  invariant(verified.ok, "expected valid device chain");
  return authorUserDeviceState({
    identity,
    progress: verified.value,
    addDevices: [
      {
        deviceId: deviceToAdd.deviceId,
        signingPublicKey: deviceToAdd.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: deviceToAdd.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
      },
    ],
    removeDeviceIds: [],
    keyEpochSecrets: [user.userKeyEpochSecret],
    signer: { kind: "root", signingPrivateKey: user.signing.signingPrivateKey },
    signedAt,
  });
}

async function runBehindAdvisoryLock<T extends readonly Promise<Response>[]>(
  acquire: Parameters<typeof holdPostgresLock>[0],
  startContenders: () => T,
): Promise<{ [K in keyof T]: Awaited<T[K]> }> {
  const lock = await holdPostgresLock(acquire);
  let contenders: T | null = null;
  let synchronizationError: unknown;
  try {
    contenders = startContenders();
    await waitForPostgresLockWait({
      blockerPid: lock.backendPid,
      minimumWaiters: contenders.length,
      queryFragment: "pg_advisory_xact_lock",
    });
  } catch (error) {
    synchronizationError = error;
  } finally {
    await lock.release();
  }
  if (!contenders) throw synchronizationError;
  const responses = (await Promise.all(contenders)) as {
    [K in keyof T]: Awaited<T[K]>;
  };
  if (synchronizationError) throw synchronizationError;
  return responses;
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "two commits racing on the same head yield one 200 and one 409",
  async () => {
    const alice = createTestUser();
    await registerAndAuthenticate(alice);
    const deviceA = generateUserDeviceKeys();
    const deviceB = generateUserDeviceKeys();
    const authoredA = await authorNextDeviceAdd(
      alice,
      deviceA,
      "2026-04-08T00:00:01.000Z",
    );
    const authoredB = await authorNextDeviceAdd(
      alice,
      deviceB,
      "2026-04-08T00:00:02.000Z",
    );

    const responses = await runBehindAdvisoryLock(
      (tx) => lockUserDeviceChain(tx, alice.userId),
      () =>
        [
          commitUserDeviceState(authoredA.bundle, alice.token),
          commitUserDeviceState(authoredB.bundle, alice.token),
        ] as const,
    );

    expect(responses.map((response) => response.status).sort()).toEqual([
      200, 409,
    ]);
    const winnerIndex = responses[0].status === 200 ? 0 : 1;
    const loser = responses[winnerIndex === 0 ? 1 : 0];
    const winnerBody = (await responses[winnerIndex].json()) as {
      readonly head: {
        readonly stateHash: string;
        readonly userId: string;
        readonly version: number;
      };
    };
    const expectedWinner = winnerIndex === 0 ? authoredA : authoredB;
    const expectedDeviceId =
      winnerIndex === 0 ? deviceA.deviceId : deviceB.deviceId;
    expect(winnerBody.head).toEqual({
      stateHash: expectedWinner.progress.stateHashes.at(-1) ?? "",
      userId: alice.userId,
      version: 2,
    });
    expect(await loser.json()).toMatchObject({
      code: "user_device_state_conflict",
    });

    const states = await db
      .select({
        stateHash: userDeviceStates.stateHash,
        version: userDeviceStates.version,
      })
      .from(userDeviceStates)
      .where(eq(userDeviceStates.userId, alice.userId))
      .orderBy(asc(userDeviceStates.version));
    expect(states.map((row) => row.version)).toEqual([1, 2]);
    expect(states[1]?.stateHash).toBe(winnerBody.head.stateHash);

    const devices = await db
      .select({ deviceId: userDevices.deviceId })
      .from(userDevices)
      .where(eq(userDevices.userId, alice.userId));
    expect(devices.map((row) => row.deviceId).sort()).toEqual(
      [alice.device.deviceId, expectedDeviceId].sort(),
    );
  },
  concurrencyTimeoutMs,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "the same head retried in parallel returns 200 for both requests",
  async () => {
    const alice = createTestUser();
    await registerAndAuthenticate(alice);
    const phone = generateUserDeviceKeys();
    const authored = await authorNextDeviceAdd(
      alice,
      phone,
      "2026-04-08T00:01:00.000Z",
    );

    const responses = await runBehindAdvisoryLock(
      (tx) => lockUserDeviceChain(tx, alice.userId),
      () =>
        [
          commitUserDeviceState(authored.bundle, alice.token),
          commitUserDeviceState(authored.bundle, alice.token),
        ] as const,
    );

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const expectedHead = {
      stateHash: authored.progress.stateHashes.at(-1) ?? "",
      userId: alice.userId,
      version: 2,
    };
    expect(await responses[0].json()).toEqual({ head: expectedHead });
    expect(await responses[1].json()).toEqual({ head: expectedHead });

    const states = await db
      .select({ version: userDeviceStates.version })
      .from(userDeviceStates)
      .where(eq(userDeviceStates.userId, alice.userId))
      .orderBy(asc(userDeviceStates.version));
    expect(states.map((row) => row.version)).toEqual([1, 2]);
  },
  concurrencyTimeoutMs,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "POST /auth/register racing PUT /auth/device-state for the same signing key lets only one succeed",
  async () => {
    const alice = createTestUser();
    await registerAndAuthenticate(alice);

    const contestedSigning = generateSigningSeedAndKeyPair();
    const contestedFingerprint = await toFingerprint(
      contestedSigning.signingPublicKey,
    );
    const contestedDevice: UserDeviceKeys = {
      ...generateUserDeviceKeys(),
      signingKeyPair: contestedSigning,
    };
    const authored = await authorNextDeviceAdd(
      alice,
      contestedDevice,
      "2026-04-08T00:02:00.000Z",
    );
    const bob = createTestUser();

    const [deviceStateRes, registerRes] = await runBehindAdvisoryLock(
      (tx) => lockSigningKeyClaims(tx, [contestedFingerprint]),
      () =>
        [
          commitUserDeviceState(authored.bundle, alice.token),
          submitRegistration(
            contestedSigning.signingPublicKey,
            contestedSigning.signingPrivateKey,
            bob.kem.publicKey,
            {
              device: bob.device,
              userKeyEpochSecret: bob.userKeyEpochSecret,
            },
          ),
        ] as const,
    );

    const successes = [deviceStateRes.status, registerRes.status].filter(
      (status) => status === 200,
    );
    expect(successes).toHaveLength(1);
    if (deviceStateRes.status === 200) {
      expect(registerRes.status).toBe(409);
    } else {
      expect(registerRes.status).toBe(200);
      expect(deviceStateRes.status).toBe(400);
      expect(await deviceStateRes.json()).toMatchObject({
        code: "user_device_state_invalid",
      });
    }

    const rootClaims = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.fingerprint, contestedFingerprint));
    const deviceClaims = await db
      .select({ deviceId: userDevices.deviceId })
      .from(userDevices)
      .where(eq(userDevices.signingKeyFingerprint, contestedFingerprint));
    expect(rootClaims.length + deviceClaims.length).toBe(1);
    expect(deviceClaims.length).toBe(deviceStateRes.status === 200 ? 1 : 0);
    expect(rootClaims.length).toBe(registerRes.status === 200 ? 1 : 0);
  },
  concurrencyTimeoutMs,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "POST /auth/register genesis device racing PUT /auth/device-state for the same signing key lets only one succeed",
  async () => {
    const alice = createTestUser();
    await registerAndAuthenticate(alice);

    const contestedSigning = generateSigningSeedAndKeyPair();
    const contestedFingerprint = await toFingerprint(
      contestedSigning.signingPublicKey,
    );
    const aliceDevice: UserDeviceKeys = {
      ...generateUserDeviceKeys(),
      signingKeyPair: contestedSigning,
    };
    const authored = await authorNextDeviceAdd(
      alice,
      aliceDevice,
      "2026-04-08T00:03:00.000Z",
    );
    const carol = createTestUser();
    const carolGenesisDevice: UserDeviceKeys = {
      ...carol.device,
      signingKeyPair: contestedSigning,
    };

    const [deviceStateRes, registerRes] = await runBehindAdvisoryLock(
      (tx) => lockSigningKeyClaims(tx, [contestedFingerprint]),
      () =>
        [
          commitUserDeviceState(authored.bundle, alice.token),
          submitRegistration(
            carol.signing.signingPublicKey,
            carol.signing.signingPrivateKey,
            carol.kem.publicKey,
            {
              device: carolGenesisDevice,
              userKeyEpochSecret: carol.userKeyEpochSecret,
            },
          ),
        ] as const,
    );

    expect([deviceStateRes.status, registerRes.status].sort()).toEqual([
      200, 400,
    ]);
    if (deviceStateRes.status === 200) {
      expect(registerRes.status).toBe(400);
      expect(await registerRes.json()).toEqual({
        error:
          "A device signing key in initialUserDeviceState is already registered",
      });
    } else {
      expect(registerRes.status).toBe(200);
      expect(deviceStateRes.status).toBe(400);
      expect(await deviceStateRes.json()).toMatchObject({
        code: "user_device_state_invalid",
      });
    }
    const deviceClaims = await db
      .select({ deviceId: userDevices.deviceId, userId: userDevices.userId })
      .from(userDevices)
      .where(eq(userDevices.signingKeyFingerprint, contestedFingerprint));
    expect(deviceClaims).toHaveLength(1);
    expect(deviceClaims[0]?.userId === alice.userId).toBe(
      deviceStateRes.status === 200,
    );
  },
  concurrencyTimeoutMs,
);
