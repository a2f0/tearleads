import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDevices } from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  commitUserDeviceState,
  requestChallenge,
} from "../../../test/helpers/api";
import {
  buildPairingRequest,
  createPairingRequest,
} from "../../../test/helpers/devicePairing";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  answerChallenge,
  deviceSignIn,
  rootSignIn,
  sessionDevice,
  tokenOf,
} from "../../../test/helpers/signIn";
import { registeredDeviceChain } from "../../../test/helpers/userDeviceChain";
import { updateLiveSession } from "../../middleware/liveSessionUpdate";
import { sessionKey } from "../../middleware/session";
import { createRouteApp } from "../../routeApp";

const answer = (user: TestUser, challenge: string) =>
  answerChallenge(challenge, user.fingerprint, user.signing.signingPrivateKey);

/** A new user, signed in as the install that registered. */
async function registeredInstall() {
  const user = createTestUser();
  const challenge = await registerUser(user);
  user.token = await tokenOf(answer(user, challenge));
  return { chain: await registeredDeviceChain(user), challenge, user };
}

/** Pairs a new phone from the registered install and returns its session token. */
async function pairPhoneFromInstall() {
  const { chain, user } = await registeredInstall();
  const phone = generateUserDeviceKeys();
  const paired = await chain.apply({ add: [phone], signer: user.device });
  expect((await commitUserDeviceState(paired.bundle, user.token)).status).toBe(
    200,
  );
  const phoneToken = await tokenOf(deviceSignIn(phone));
  return { chain, phone, phoneToken, user };
}

test("a removal ends the session that the device registered with", async () => {
  const { chain, user } = await registeredInstall();
  expect(await sessionDevice(user.token)).toBe(user.device.deviceId);

  // The install approves a phone, as a device. That is not its own enrollment.
  const phone = generateUserDeviceKeys();
  const paired = await chain.apply({ add: [phone], signer: user.device });
  expect((await commitUserDeviceState(paired.bundle, user.token)).status).toBe(
    200,
  );
  expect(await sessionDevice(user.token)).toBe(user.device.deviceId);
  const phoneToken = await tokenOf(deviceSignIn(phone));

  const removed = await chain.apply({ remove: [user.device], signer: phone });
  expect((await commitUserDeviceState(removed.bundle, phoneToken)).status).toBe(
    200,
  );
  expect(await sessionDevice(user.token)).toBe(401);
  expect(await sessionDevice(phoneToken)).toBe(phone.deviceId);
});

test("a root session belongs to the first device that it enrolls", async () => {
  const { chain, user } = await registeredInstall();
  const [tablet, other] = [generateUserDeviceKeys(), generateUserDeviceKeys()];
  const token = await rootSignIn(user);
  const bystander = await rootSignIn(user);
  expect(await sessionDevice(token)).toBeNull();

  const enrolled = await chain.apply({ add: [tablet] });
  expect((await commitUserDeviceState(enrolled.bundle, token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBe(tablet.deviceId);

  // Earlier web apps approve a device with the root key.
  const approved = await chain.apply({ add: [other] });
  expect((await commitUserDeviceState(approved.bundle, token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBe(tablet.deviceId);
  // Only the session that enrolled the device belongs to it.
  expect(await sessionDevice(bystander)).toBeNull();
  expect(await sessionDevice(user.token)).toBe(user.device.deviceId);

  const removed = await chain.apply({ remove: [tablet], signer: user.device });
  expect((await commitUserDeviceState(removed.bundle, user.token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBe(401);
  expect(await sessionDevice(user.token)).toBe(user.device.deviceId);
});

test("a removal ends the sessions that name no device, but not its own", async () => {
  const { chain, phone, phoneToken, user } = await pairPhoneFromInstall();
  // One of these could be the laptop's, from before sessions recorded a device.
  const unknown = await rootSignIn(user);
  const caller = await rootSignIn(user);

  const removed = await chain.apply({ remove: [user.device] });
  expect((await commitUserDeviceState(removed.bundle, caller)).status).toBe(
    200,
  );
  expect(await sessionDevice(unknown)).toBe(401);
  expect(await sessionDevice(user.token)).toBe(401);
  expect(await sessionDevice(caller)).toBeNull();
  expect(await sessionDevice(phoneToken)).toBe(phone.deviceId);
});

test("a device that asked to be paired is not the one that approves it", async () => {
  const { chain, user } = await registeredInstall();
  const tablet = generateUserDeviceKeys();
  const { body } = buildPairingRequest(tablet);
  expect((await createPairingRequest(body)).status).toBe(200);

  // An earlier web app, whose session names no device, approves with the root
  // key. The session must not live on as the tablet's when the laptop goes.
  const token = await rootSignIn(user);
  const approved = await chain.apply({ add: [tablet] });
  expect((await commitUserDeviceState(approved.bundle, token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBeNull();

  const removed = await chain.apply({ remove: [user.device], signer: tablet });
  const tabletToken = await tokenOf(deviceSignIn(tablet));
  expect(
    (await commitUserDeviceState(removed.bundle, tabletToken)).status,
  ).toBe(200);
  expect(await sessionDevice(token)).toBe(401);
});

test("a session whose tie failed names no device and ends with a removal", async () => {
  const { chain, user } = await registeredInstall();
  const tablet = generateUserDeviceKeys();
  const token = await rootSignIn(user);
  const enrolled = await chain.apply({ add: [tablet] });
  const consoleError = spyOn(console, "error").mockImplementation(() => {});
  try {
    const app = createRouteApp({
      tieSessionToDevice: async () => {
        throw new Error("session store unavailable");
      },
    });
    const stored = await commitUserDeviceState(enrolled.bundle, token, app);
    expect(stored.status).toBe(200);
    expect(consoleError).toHaveBeenCalledTimes(1);
  } finally {
    consoleError.mockRestore();
  }
  expect(await sessionDevice(token)).toBeNull();
  // The answer was lost as well, so the install sends it again.
  expect((await commitUserDeviceState(enrolled.bundle, token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBeNull();

  const removed = await chain.apply({ remove: [tablet], signer: user.device });
  expect((await commitUserDeviceState(removed.bundle, user.token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBe(401);
});

test("a pairing request under a foreign device id changes nothing", async () => {
  const { chain, user } = await registeredInstall();
  const [tablet, stranger] = [
    generateUserDeviceKeys(),
    generateUserDeviceKeys(),
  ];
  const { body } = buildPairingRequest({
    ...stranger,
    deviceId: tablet.deviceId,
  });
  expect((await createPairingRequest(body)).status).toBe(200);

  const token = await rootSignIn(user);
  const enrolled = await chain.apply({ add: [tablet] });
  expect((await commitUserDeviceState(enrolled.bundle, token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBe(tablet.deviceId);
});

test("only an enrollment ties a root session to a device", async () => {
  const { chain, user } = await registeredInstall();
  const token = await rootSignIn(user);
  const changes = [
    // An install that signed in without enrolling pairs as the device it is.
    { add: [generateUserDeviceKeys()], signer: user.device },
    { add: [generateUserDeviceKeys(), generateUserDeviceKeys()] },
    { rotate: true },
  ];
  for (const change of changes) {
    const { bundle } = await chain.apply(change);
    expect((await commitUserDeviceState(bundle, token)).status).toBe(200);
    expect(await sessionDevice(token)).toBeNull();
  }
});

test("a recovery that removes the other devices keeps its session", async () => {
  const { chain, phone, phoneToken, user } = await pairPhoneFromInstall();

  const token = await rootSignIn(user);
  const replacement = generateUserDeviceKeys();
  const recovered = await chain.apply({
    add: [replacement],
    remove: [user.device, phone],
  });
  expect((await commitUserDeviceState(recovered.bundle, token)).status).toBe(
    200,
  );
  expect(await sessionDevice(token)).toBe(replacement.deviceId);
  expect(await sessionDevice(user.token)).toBe(401);
  expect(await sessionDevice(phoneToken)).toBe(401);
});

test("a registration's challenge names its device for one answer only", async () => {
  const { challenge, user } = await registeredInstall();
  // It was used.
  expect((await answer(user, challenge)).status).toBe(401);
  expect(await sessionDevice(await rootSignIn(user))).toBeNull();

  // A later challenge replaced it.
  const replaced = createTestUser();
  const first = await registerUser(replaced);
  const { challenge: second } = await (
    await requestChallenge(replaced.fingerprint)
  ).json();
  const token = await tokenOf(answer(replaced, second));
  expect(await sessionDevice(token)).toBeNull();
  expect((await answer(replaced, first)).status).toBe(401);
});

test("a device removed before its first sign-in gets no session", async () => {
  const user = createTestUser();
  const challenge = await registerUser(user);
  await db
    .update(userDevices)
    .set({ removedVersion: 2 })
    .where(eq(userDevices.userId, user.userId));
  const refused = await answer(user, challenge);
  expect(refused.status).toBe(404);
  // The text that tells an install so, as in challenge.test.ts.
  expect((await refused.json()).error).toBe("Unknown fingerprint");
});

test("a removal that missed the session ends it within a minute", async () => {
  const { user } = await registeredInstall();
  await db
    .update(userDevices)
    .set({ removedVersion: 2 })
    .where(eq(userDevices.userId, user.userId));
  expect(await sessionDevice(user.token)).toBe(user.device.deviceId);

  await updateLiveSession(sessionKey(user.token), (session) => ({
    ...session,
    lastActiveAt: session.lastActiveAt - 60_000,
  }));
  expect(await sessionDevice(user.token)).toBe(401);
});

test("nobody gets a device by sending its enrollment again", async () => {
  const { chain, user } = await registeredInstall();
  const [tablet, own] = [generateUserDeviceKeys(), await rootSignIn(user)];
  const enrolled = await chain.apply({ add: [tablet] });
  expect((await commitUserDeviceState(enrolled.bundle, own)).status).toBe(200);
  expect(await sessionDevice(own)).toBe(tablet.deviceId);

  // The chain and the keys that a session may read are enough to rebuild it.
  const other = await rootSignIn(user);
  expect((await commitUserDeviceState(enrolled.bundle, other)).status).toBe(
    200,
  );
  expect(await sessionDevice(other)).toBeNull();

  const removed = await chain.apply({ remove: [user.device], signer: tablet });
  expect((await commitUserDeviceState(removed.bundle, own)).status).toBe(200);
  expect(await sessionDevice(other)).toBe(401);
  expect(await sessionDevice(own)).toBe(tablet.deviceId);
});
