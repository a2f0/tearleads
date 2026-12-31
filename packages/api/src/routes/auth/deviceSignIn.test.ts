import { beforeAll, expect, test } from "bun:test";
import {
  authorUserDeviceState,
  generateUserDeviceKeys,
  toFingerprint,
} from "@tearleads/crypto";
import type { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
} from "../../../test/helpers/api";
import { registeredDeviceChain } from "../../../test/helpers/auth/userDeviceChain";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  deviceSignIn,
  rootSignIn,
  listSessions as sessions,
  signIn,
} from "../../../test/helpers/signIn";

const alice = createTestUser();
let chain: UserDeviceChainFixture;
const laptop = alice.device;
const phone = generateUserDeviceKeys();
let laptopToken = "";
let phoneToken = "";

beforeAll(async () => {
  await registerAndAuthenticate(alice);
  chain = await registeredDeviceChain(alice);
});

test("an enrolled device signs in with its own key", async () => {
  const res = await deviceSignIn(laptop);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.userId).toBe(alice.userId);
  laptopToken = body.token;

  // The session is bound to the device and still records the root key.
  const listed = await sessions(laptopToken);
  const current = listed.body.sessions.find(
    (session: { isCurrent: boolean }) => session.isCurrent,
  );
  expect(current).toMatchObject({
    deviceId: laptop.deviceId,
    signingKeyFingerprint: alice.fingerprint,
  });
  // A root session that has enrolled none names no device.
  const root = (await sessions(alice.token)).body.sessions.find(
    (session: { isCurrent: boolean }) => session.isCurrent,
  );
  expect(root.deviceId).toBeNull();
});

test("a device key is not signed for by another key", async () => {
  const fingerprint = await toFingerprint(
    laptop.signingKeyPair.signingPublicKey,
  );
  // The root key signing a challenge issued for the device key.
  expect(
    (await signIn(fingerprint, alice.signing.signingPrivateKey)).status,
  ).toBe(401);
  // The device key signing a challenge issued for the root key.
  expect(
    (await signIn(alice.fingerprint, laptop.signingKeyPair.signingPrivateKey))
      .status,
  ).toBe(401);
  // A key no chain holds.
  expect((await deviceSignIn(generateUserDeviceKeys())).status).toBe(404);
});

test("removing a device ends its sessions and its sign-ins", async () => {
  const paired = await chain.apply({ add: [phone], signer: laptop });
  expect((await commitUserDeviceState(paired.bundle, laptopToken)).status).toBe(
    200,
  );
  const signedIn = await deviceSignIn(phone);
  expect(signedIn.status).toBe(200);
  phoneToken = (await signedIn.json()).token;
  expect((await sessions(phoneToken)).status).toBe(200);

  // The laptop, signed in with its device key, revokes the phone.
  const revoked = await chain.apply({ remove: [phone], signer: laptop });
  expect(
    (await commitUserDeviceState(revoked.bundle, laptopToken)).status,
  ).toBe(200);

  // The phone's session is gone, and its key no longer signs in.
  expect((await sessions(phoneToken)).status).toBe(401);
  expect((await deviceSignIn(phone)).status).toBe(404);
  // The laptop's device session is untouched. The root session names no device,
  // so it could be the phone's.
  expect((await sessions(laptopToken)).status).toBe(200);
  expect((await sessions(alice.token)).status).toBe(401);
  expect(
    (await (await fetchUserDeviceChain(alice.userId, laptopToken)).json()).head
      .version,
  ).toBe(3);
});

test("a device changes the user's devices with its own key, itself included", async () => {
  const tablet = generateUserDeviceKeys();
  const paired = await chain.apply({ add: [tablet], signer: laptop });
  expect((await commitUserDeviceState(paired.bundle, laptopToken)).status).toBe(
    200,
  );

  // A session that the root key opened takes what a device signed, too.
  for (const token of [laptopToken, await rootSignIn(alice)]) {
    for (const { deviceId } of [laptop, tablet]) {
      for (const change of [
        { updateDeviceLabels: { [deviceId]: `Named ${token.slice(-4)}` } },
        {
          updateDeviceDescriptors: {
            [deviceId]: { os: `OS ${token.slice(-4)}`, platform: "web" },
          },
        },
      ] as const) {
        const changed = await authorUserDeviceState({
          addDevices: [],
          identity: chain.identity,
          keyEpochSecrets: chain.secrets,
          progress: chain.progress,
          removeDeviceIds: [],
          signedAt: chain.nextSignedAt(),
          signer: chain.signerFor(laptop),
          ...change,
        });
        const committed = await commitUserDeviceState(changed.bundle, token);
        expect(committed.status).toBe(200);
        chain.progress = changed.progress;
      }
    }
  }

  const left = await chain.apply({ remove: [laptop], signer: laptop });
  expect((await commitUserDeviceState(left.bundle, laptopToken)).status).toBe(
    200,
  );
  expect((await sessions(laptopToken)).status).toBe(401);
  expect((await deviceSignIn(laptop)).status).toBe(404);
  expect((await deviceSignIn(tablet)).status).toBe(200);
});
