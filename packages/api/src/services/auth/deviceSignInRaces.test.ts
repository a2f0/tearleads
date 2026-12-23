import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDevices } from "@tearleads/api-shared/schema";
import {
  authChallengeSigningBytes,
  generateUserDeviceKeys,
  sign,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { and, eq } from "drizzle-orm";
import { enrolledUser } from "../../../test/helpers/enrolledUser";
import { createRecordActivityUnlessSuspended } from "../../middleware/userActivity";
import { isUserSuspended } from "../../middleware/userSuspension";
import { createChallenge } from "./createChallenge";
import { openLoginSession } from "./loginSession";
import {
  commitUserDeviceState,
  type UserDeviceSessionStore,
} from "./userDeviceState";
import { VerifyChallengeError, verifyChallenge } from "./verifyChallenge";

const API_ORIGIN = "https://api.example.test";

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
        { id: "phone-session", deviceId: phone.deviceId, isCurrent: false },
        { id: "laptop-session", deviceId: laptop.deviceId, isCurrent: false },
        { id: "root-session", deviceId: null, isCurrent: false },
        { id: "calling-session", deviceId: null, isCurrent: true },
      ];
    },
    tieSessionToDevice: async () => true,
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
  expect(retried.head).toMatchObject({ userId, version: 3 });
  expect(destroyed).toEqual(["phone-session", "root-session"]);
});

test("a retried enrollment ties the session that the first try did not", async () => {
  const { caller, chain, runtime } = await enrolledUser();
  const tablet = generateUserDeviceKeys();
  const enrollment = await chain.apply({ add: [tablet] });
  const tied: unknown[] = [];
  const commit = (failing: boolean, sessionDeviceId: string | null) =>
    commitUserDeviceState(
      runtime,
      {
        destroyUserSession: async () => true,
        listUserSessions: async () => [],
        tieSessionToDevice: async (tie) => {
          if (failing) throw new Error("session store unavailable");
          tied.push(tie);
          return true;
        },
      },
      { ...caller, sessionDeviceId },
      enrollment.bundle,
    );

  // The state is stored, then the tie fails: the caller sees an error.
  await expect(commit(true, null)).rejects.toThrow("session store unavailable");
  await commit(false, null);
  const tie = { deviceId: tablet.deviceId, sessionToken: caller.sessionToken };
  expect(tied).toEqual([tie]);

  // A session that has its device already is left alone.
  await commit(false, tablet.deviceId);
  expect(tied).toEqual([tie]);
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
  // A root session names no device until it enrolls one.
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
