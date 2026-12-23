import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDevices } from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  commitUserDeviceState,
  requestChallenge,
} from "../../../test/helpers/api";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  answerChallenge,
  deviceSignIn,
  rootSignIn,
  sessionDevice,
  tokenOf,
} from "../../../test/helpers/signIn";
import { registeredDeviceChain } from "../../../test/helpers/userDeviceChain";
import { get, setKeepTtl } from "../../adapters/keyValueStore";
import { parseSessionData, sessionKey } from "../../middleware/session";

const answer = (user: TestUser, challenge: string) =>
  answerChallenge(challenge, user.fingerprint, user.signing.signingPrivateKey);

/** A new user, signed in as the install that registered. */
async function registeredInstall() {
  const user = createTestUser();
  const challenge = await registerUser(user);
  user.token = await tokenOf(answer(user, challenge));
  return { chain: await registeredDeviceChain(user), challenge, user };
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
  // The answer to the first try was lost, so it is sent again.
  for (const _ of [1, 2]) {
    expect((await commitUserDeviceState(enrolled.bundle, token)).status).toBe(
      200,
    );
    expect(await sessionDevice(token)).toBe(tablet.deviceId);
  }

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
  expect(await sessionDevice(bystander)).toBeNull();
  expect(await sessionDevice(user.token)).toBe(user.device.deviceId);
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
  const { chain, user } = await registeredInstall();
  const phone = generateUserDeviceKeys();
  const paired = await chain.apply({ add: [phone], signer: user.device });
  expect((await commitUserDeviceState(paired.bundle, user.token)).status).toBe(
    200,
  );
  const phoneToken = await tokenOf(deviceSignIn(phone));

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
  expect((await answer(user, challenge)).status).toBe(404);
});

test("a removal that missed the session ends it within a minute", async () => {
  const { user } = await registeredInstall();
  await db
    .update(userDevices)
    .set({ removedVersion: 2 })
    .where(eq(userDevices.userId, user.userId));
  expect(await sessionDevice(user.token)).toBe(user.device.deviceId);

  const key = sessionKey(user.token);
  const session = parseSessionData((await get(key)) ?? "");
  if (!session) throw new Error("expected a session");
  await setKeepTtl(
    key,
    JSON.stringify({ ...session, lastActiveAt: session.lastActiveAt - 60_000 }),
  );
  expect(await sessionDevice(user.token)).toBe(401);
});
