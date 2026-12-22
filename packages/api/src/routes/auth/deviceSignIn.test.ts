import { beforeAll, expect, test } from "bun:test";
import {
  authChallengeSigningBytes,
  authorUserDeviceState,
  generateUserDeviceKeys,
  sign,
  toFingerprint,
  type UserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { UserDeviceChainFixture } from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
  requestChallenge,
  submitVerify,
} from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

const alice = createTestUser();
let chain: UserDeviceChainFixture;
const laptop = alice.device;
const phone = generateUserDeviceKeys();
let laptopToken = "";
let phoneToken = "";

beforeAll(async () => {
  await registerAndAuthenticate(alice);
  chain = new UserDeviceChainFixture({
    identity: {
      userId: alice.userId,
      rootSigningPublicKey: alice.signing.signingPublicKey,
      rootRecoveryPublicKey: alice.kem.publicKey,
    },
    rootRecoveryKeyPair: alice.kem,
    rootSigningKeyPair: alice.signing,
  });
  const served = (await (
    await fetchUserDeviceChain(alice.userId, alice.token)
  ).json()) as { links: UserDeviceStateLink[] };
  const verified = await verifyUserDeviceChain({
    identity: chain.identity,
    links: served.links,
  });
  if (!verified.ok) throw verified.error;
  chain.progress = verified.value;
  chain.secrets[0] = alice.userKeyEpochSecret;
});

/** Signs in with `key`, claiming to be the key `fingerprint` names. */
async function signIn(
  fingerprint: string,
  signingPrivateKey: Uint8Array,
): Promise<Response> {
  const challenged = await requestChallenge(fingerprint);
  if (challenged.status !== 200) return challenged;
  const { challenge } = await challenged.json();
  return submitVerify(
    fingerprint,
    sign(
      authChallengeSigningBytes({
        apiOrigin: "http://localhost",
        challengeHex: challenge,
        fingerprint,
      }),
      signingPrivateKey,
    ),
  );
}

function deviceSignIn(device: UserDeviceKeys): Promise<Response> {
  return toFingerprint(device.signingKeyPair.signingPublicKey).then(
    (fingerprint) =>
      signIn(fingerprint, device.signingKeyPair.signingPrivateKey),
  );
}

async function sessions(token: string) {
  const res = await routeApp.request("/auth/sessions", {
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    status: res.status,
    body: res.status === 200 ? await res.json() : null,
  };
}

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
  // The root's own session names no device.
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
  // The laptop's device session and the root session are untouched.
  expect((await sessions(laptopToken)).status).toBe(200);
  expect((await sessions(alice.token)).status).toBe(200);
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
  for (const token of [laptopToken, alice.token]) {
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
