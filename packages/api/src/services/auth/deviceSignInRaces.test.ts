import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDevices } from "@tearleads/api-shared/schema";
import {
  authChallengeSigningBytes,
  generateUserDeviceKeys,
  sign,
  toFingerprint,
} from "@tearleads/crypto";
import { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import {
  createRegistrationRequest,
  createServiceTestRuntime,
} from "../../../test/helpers/serviceRuntime";
import { createRecordActivityUnlessSuspended } from "../../middleware/userActivity";
import { isUserSuspended } from "../../middleware/userSuspension";
import { createChallenge } from "./createChallenge";
import { openLoginSession } from "./loginSession";
import { registerUser } from "./registration";
import {
  commitUserDeviceState,
  type UserDeviceSessionStore,
} from "./userDeviceState";
import { VerifyChallengeError, verifyChallenge } from "./verifyChallenge";

const API_ORIGIN = "https://api.example.test";

/** A registered user whose chain holds two devices. */
async function enrolledUser() {
  const runtime = createServiceTestRuntime();
  const user = createTestUser();
  const { userId } = await registerUser(
    runtime,
    await createRegistrationRequest(user),
  );
  const chain = new UserDeviceChainFixture({
    identity: {
      userId,
      rootSigningPublicKey: user.signing.signingPublicKey,
      rootRecoveryPublicKey: user.kem.publicKey,
    },
    rootRecoveryKeyPair: user.kem,
    rootSigningKeyPair: user.signing,
  });
  const laptop = generateUserDeviceKeys();
  const phone = generateUserDeviceKeys();
  const caller = { sessionToken: "caller-token", userId };
  const noSessions: UserDeviceSessionStore = {
    destroyUserSession: async () => true,
    listUserSessions: async () => [],
  };
  const genesis = await chain.apply({ add: [laptop, phone] });
  await commitUserDeviceState(runtime, noSessions, caller, genesis.bundle);
  return { caller, chain, laptop, phone, runtime, userId };
}

test("a device removed while its sign-in is in flight gets no session", async () => {
  const { phone, runtime, userId } = await enrolledUser();
  const fingerprint = await toFingerprint(
    phone.signingKeyPair.signingPublicKey,
  );
  const { challenge } = await createChallenge(runtime, { fingerprint });
  const revoked: { sessionId: string; userId: string }[] = [];
  // The removal commits after verify read the device and before the new
  // session existed, so its sweep could not have found this session.
  runtime.sessionTokenIssuer.createSession = async () => {
    await db
      .update(userDevices)
      .set({ removedVersion: 2 })
      .where(
        and(
          eq(userDevices.userId, userId),
          eq(userDevices.deviceId, phone.deviceId),
        ),
      );
    return { sessionId: "raced-session", token: "raced-token" };
  };
  runtime.sessionTokenIssuer.revokeSession = async (session) => {
    revoked.push(session);
    return true;
  };

  const error = await verifyChallenge(runtime, {
    apiOrigin: API_ORIGIN,
    fingerprint,
    signature: bytesToBase64(
      sign(
        authChallengeSigningBytes({
          apiOrigin: API_ORIGIN,
          challengeHex: challenge,
          fingerprint,
        }),
        phone.signingKeyPair.signingPrivateKey,
      ),
    ),
  }).catch((cause: unknown) => cause);

  expect(error).toBeInstanceOf(VerifyChallengeError);
  expect(error).toHaveProperty("reason", "unknown_fingerprint");
  expect(revoked).toEqual([{ sessionId: "raced-session", userId }]);
});

test("a retried removal sweeps the removed device's sessions again", async () => {
  const { caller, chain, laptop, phone, runtime, userId } =
    await enrolledUser();
  const revocation = await chain.apply({ remove: [phone], signer: laptop });
  const destroyed: string[] = [];
  const sessions = (failing: boolean): UserDeviceSessionStore => ({
    destroyUserSession: async ({ sessionId }) => {
      destroyed.push(sessionId);
      return true;
    },
    listUserSessions: async () => {
      if (failing) throw new Error("session store unavailable");
      return [
        { id: "phone-session", deviceId: phone.deviceId },
        { id: "laptop-session", deviceId: laptop.deviceId },
        { id: "root-session", deviceId: null },
      ];
    },
  });

  // The state is stored, then the sweep fails: the caller sees an error.
  await expect(
    commitUserDeviceState(runtime, sessions(true), caller, revocation.bundle),
  ).rejects.toThrow("session store unavailable");
  expect(destroyed).toEqual([]);

  // The retry finds the state already stored and sweeps all the same.
  const retried = await commitUserDeviceState(
    runtime,
    sessions(false),
    caller,
    revocation.bundle,
  );
  expect(retried.head).toMatchObject({ userId, version: 2 });
  expect(destroyed).toEqual(["phone-session"]);
});

function removeDevice(userId: string, deviceId: string) {
  return db
    .update(userDevices)
    .set({ removedVersion: 2 })
    .where(
      and(eq(userDevices.userId, userId), eq(userDevices.deviceId, deviceId)),
    );
}

test("standing reads name only the devices the chain holds active", async () => {
  const { laptop, phone, userId } = await enrolledUser();
  const record = createRecordActivityUnlessSuspended(db);
  const active = async () =>
    [
      ...(await record({ lastActiveAt: Date.now(), userId })).activeDeviceIds,
    ].sort();
  expect(await active()).toEqual([laptop.deviceId, phone.deviceId].sort());
  // Websocket liveness asks the same of a device's session.
  expect(await isUserSuspended(userId, phone.deviceId)).toBe(false);

  await removeDevice(userId, phone.deviceId);

  expect(await active()).toEqual([laptop.deviceId]);
  expect(await isUserSuspended(userId, phone.deviceId)).toBe(true);
  expect(await isUserSuspended(userId, laptop.deviceId)).toBe(false);
  // A root session names no device.
  expect(await isUserSuspended(userId, null)).toBe(false);
});

test("a reissued session is checked against a fresh standing", async () => {
  const { phone, runtime, userId } = await enrolledUser();
  const revoked: string[] = [];
  let opened = 0;
  runtime.sessionTokenIssuer.createSession = async () => {
    opened += 1;
    if (opened > 1) return { sessionId: "second", token: "second" };
    // The first standing still holds the device and names a requirement the
    // sign-in had not read, so the session is reissued; the device is
    // removed before the second session exists and its stamp fails.
    await removeDevice(userId, phone.deviceId);
    return {
      sessionId: "first",
      token: "first",
      standing: {
        activeDeviceIds: [phone.deviceId],
        suspended: false,
        twoFactorEnabled: false,
        twoFactorRequiredOrganizationIds: [crypto.randomUUID()],
      },
    };
  };
  runtime.sessionTokenIssuer.revokeSession = async ({ sessionId }) => {
    revoked.push(sessionId);
    return true;
  };

  const session = await openLoginSession(runtime, {
    deviceId: phone.deviceId,
    fingerprint: "a".repeat(64),
    twoFactorRequiredOrganizationIds: [],
    twoFactorVerified: false,
    userId,
  });

  expect(session.status).toBe("device_removed");
  expect(revoked).toEqual(["first", "second"]);
});
