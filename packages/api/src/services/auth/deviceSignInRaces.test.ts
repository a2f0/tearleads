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
import { createChallenge } from "./createChallenge";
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
