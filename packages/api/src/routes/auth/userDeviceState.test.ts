import { beforeAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import {
  generateUserDeviceKeys,
  recoverUserKeyEpochSecrets,
  resolveUserDeviceSigner,
  type UserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
  verifyUserDeviceStateBundle,
} from "@tearleads/crypto";
import {
  signUserDeviceState,
  UserDeviceChainFixture,
} from "@tearleads/crypto/user-device-state-test-fixtures";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { asc, eq, inArray } from "drizzle-orm";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
  fetchUserDeviceKeys,
  submitRegistration,
} from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { rootSignIn } from "../../../test/helpers/signIn";
import { routeApp } from "../../routeApp";
import { loadUserDeviceChainPage } from "../../workflows/auth/userDevices/store";

/** A registered user's chain, authored locally and committed through the API. */
function chainFor(user: TestUser): UserDeviceChainFixture {
  return new UserDeviceChainFixture({
    identity: {
      userId: user.userId,
      rootSigningPublicKey: user.signing.signingPublicKey,
      rootRecoveryPublicKey: user.kem.publicKey,
    },
    rootRecoveryKeyPair: user.kem,
    rootSigningKeyPair: user.signing,
  });
}

const alice = createTestUser();
const bob = createTestUser();
const carol = createTestUser();
let chain: UserDeviceChainFixture;
let laptop: UserDeviceKeys;
let phone: UserDeviceKeys;

beforeAll(async () => {
  await registerAndAuthenticate(alice);
  await registerAndAuthenticate(bob);
  await registerAndAuthenticate(carol);
  // Registration now commits genesis v1 atomically; clear these users'
  // genesis rows so this suite keeps exercising the empty-chain and genesis
  // PUT /auth/device-state paths directly.
  const userIds = [alice.userId, bob.userId, carol.userId];
  await db.delete(userDevices).where(inArray(userDevices.userId, userIds));
  await db
    .delete(userDeviceStates)
    .where(inArray(userDeviceStates.userId, userIds));
  chain = chainFor(alice);
  laptop = generateUserDeviceKeys();
  phone = generateUserDeviceKeys();
});

async function commitNext(
  change: Parameters<UserDeviceChainFixture["apply"]>[0],
): Promise<Response> {
  const authored = await chain.apply(change);
  return commitUserDeviceState(authored.bundle, alice.token);
}

test("a session is required", async () => {
  expect((await commitUserDeviceState({}, "")).status).toBe(401);
  expect((await fetchUserDeviceChain(alice.userId, "")).status).toBe(401);
  expect((await fetchUserDeviceKeys("")).status).toBe(401);
});

test("a user with no chain has an empty page and no keys", async () => {
  const res = await fetchUserDeviceChain(alice.userId, bob.token);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ head: null, links: [] });
  expect((await fetchUserDeviceKeys(alice.token)).status).toBe(404);
  expect(
    (await fetchUserDeviceChain(crypto.randomUUID(), bob.token)).status,
  ).toBe(404);
  expect((await fetchUserDeviceChain("not-a-uuid", bob.token)).status).toBe(
    400,
  );
});

test("genesis must be signed by the registered root identity", async () => {
  // A well-formed genesis for alice's user id under another root.
  const impostor = new UserDeviceChainFixture({
    ...chainFor(bob).root,
    identity: { ...chainFor(bob).identity, userId: alice.userId },
  });
  const forged = await impostor.apply({ add: [generateUserDeviceKeys()] });
  const res = await commitUserDeviceState(forged.bundle, alice.token);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "user_device_state_invalid" });
});

test("genesis enrolls the first device and is served to other users", async () => {
  const res = await commitNext({ add: [laptop] });
  expect(res.status).toBe(200);
  const head = {
    stateHash: chain.verified.stateHashes[0],
    userId: alice.userId,
    version: 1,
  };
  expect(await res.json()).toEqual({ head });

  // The stored head with anything changed is not a retry.
  const [genesisBundle] = chain.bundles;
  if (!genesisBundle) throw new Error("missing genesis");
  for (const tampered of [
    { ...genesisBundle, keyEnvelopes: genesisBundle.keyEnvelopes.slice(1) },
    {
      ...genesisBundle,
      link: { ...genesisBundle.link, addedDeviceKeys: [] },
    },
  ]) {
    const refused = await commitUserDeviceState(tampered, alice.token);
    expect(refused.status).toBe(409);
  }

  // Sending the stored head again is a retry, not a conflict.
  const retry = await commitUserDeviceState(
    chain.bundles[0] ?? {},
    alice.token,
  );
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual({ head });

  // Bob reads the chain and verifies it against alice's root identity.
  const served = await (
    await fetchUserDeviceChain(alice.userId, bob.token)
  ).json();
  expect(served.head).toEqual(head);
  const links: UserDeviceStateLink[] = served.links;
  expect(
    await verifyUserDeviceChain({ identity: chain.identity, links }),
  ).toEqual({ ok: true, value: chain.verified });
});

test("only the caller's own chain can be committed to", async () => {
  const res = await commitUserDeviceState(chain.bundles[0] ?? {}, bob.token);
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({
    code: "user_device_state_unauthorized",
  });
});

test("a device pairs another, and the new device reads its key epoch", async () => {
  expect((await commitNext({ add: [phone], signer: laptop })).status).toBe(200);

  // A reader resumes after the version it holds and gets only what is new.
  const page = await (
    await fetchUserDeviceChain(alice.userId, bob.token, 1)
  ).json();
  expect(page.head.version).toBe(2);
  expect(page.links).toHaveLength(1);
  expect(
    page.links[0].addedDeviceKeys.map(
      (keys: { deviceId: string }) => keys.deviceId,
    ),
  ).toEqual([phone.deviceId]);
  expect(page.links[0].userEncryptionPublicKey).toBeNull();
  expect(
    (await (await fetchUserDeviceChain(alice.userId, bob.token, 2)).json())
      .links,
  ).toEqual([]);

  // The phone verifies the served bundle and recovers the key epoch from it.
  const keys = await (await fetchUserDeviceKeys(alice.token)).json();
  expect(keys.head.version).toBe(2);
  const previous = await verifyUserDeviceChain({
    identity: chain.identity,
    links: chain.links.slice(0, 1),
  });
  if (!previous.ok) throw previous.error;
  const verified = await verifyUserDeviceStateBundle({
    identity: chain.identity,
    progress: previous.value,
    bundle: {
      link: page.links[0],
      keyEnvelopes: keys.keyEnvelopes,
      sealedUserKeyring: keys.sealedUserKeyring,
    },
  });
  if (!verified.ok) throw verified.error;
  expect(
    await recoverUserKeyEpochSecrets({
      verified: verified.value,
      deviceId: phone.deviceId,
      secretKey: phone.encapsulationKeyPair.secretKey,
    }),
  ).toEqual(chain.secrets);

  // Only the head keeps envelopes.
  const rows = await db
    .select({
      hasEnvelopes: userDeviceStates.keyEnvelopes,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, alice.userId))
    .orderBy(asc(userDeviceStates.version));
  expect(rows.map((row) => row.hasEnvelopes !== null)).toEqual([false, true]);
});

test("a state that does not extend the head is a conflict", async () => {
  // A second version 2, as a device that missed the pairing would author.
  const stale = chainFor(alice);
  stale.secrets.splice(0, stale.secrets.length, ...chain.secrets);
  stale.progress = await genesisProgress();
  const fork = await stale.author({
    add: [generateUserDeviceKeys()],
    signer: laptop,
  });
  const res = await commitUserDeviceState(fork.bundle, alice.token);
  expect(res.status).toBe(409);
  expect(await res.json()).toMatchObject({
    code: "user_device_state_conflict",
  });
});

async function progressThrough(version: number) {
  const verified = await verifyUserDeviceChain({
    identity: chain.identity,
    links: chain.links.slice(0, version),
  });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

async function genesisProgress() {
  const genesis = await verifyUserDeviceChain({
    identity: chain.identity,
    links: chain.links.slice(0, 1),
  });
  if (!genesis.ok) throw genesis.error;
  return genesis.value;
}

test("artifacts the state does not sign are refused", async () => {
  const authored = await chain.author({ rotate: false, signer: laptop });
  const res = await commitUserDeviceState(
    { ...authored.bundle, keyEnvelopes: authored.bundle.keyEnvelopes.slice(1) },
    alice.token,
  );
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "user_device_state_invalid" });
  // A body that is not a bundle at all never reaches the verifier.
  const malformed = await commitUserDeviceState({ link: {} }, alice.token);
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({ error: "Invalid request" });
  for (const afterVersion of ["-1", "01", "abc"]) {
    const res = await routeApp.request(
      `/auth/device-states/${alice.userId}?afterVersion=${afterVersion}`,
      { headers: { Authorization: `Bearer ${alice.token}` } },
    );
    expect(res.status).toBe(400);
  }
});

test("revoking a device rotates the key epoch and stops it signing", async () => {
  expect((await commitNext({ remove: [phone], signer: laptop })).status).toBe(
    200,
  );
  const devices = await db
    .select({
      deviceId: userDevices.deviceId,
      removedVersion: userDevices.removedVersion,
    })
    .from(userDevices)
    .where(eq(userDevices.userId, alice.userId));
  expect(
    devices.find((device) => device.deviceId === phone.deviceId)
      ?.removedVersion,
  ).toBe(3);
  expect(
    devices.find((device) => device.deviceId === laptop.deviceId)
      ?.removedVersion,
  ).toBeNull();

  // A retry of this head, keyring and all, succeeds however its arrays are
  // ordered; the same head with a stray key is not a retry.
  const revocation = chain.bundles[2];
  if (!revocation) throw new Error("missing revocation");
  const retried = await commitUserDeviceState(
    { ...revocation, keyEnvelopes: [...revocation.keyEnvelopes].reverse() },
    alice.token,
  );
  expect(retried.status).toBe(200);
  expect((await retried.json()).head.version).toBe(3);
  expect(
    (await commitUserDeviceState({ ...revocation, extra: 1 }, alice.token))
      .status,
  ).toBe(400);

  // The keyring is stored on the new head and recovers both key epochs.
  const keys = await (await fetchUserDeviceKeys(alice.token)).json();
  expect(keys.head.version).toBe(3);
  expect(keys.sealedUserKeyring).not.toBeNull();
  const rotationLink = chain.links[2];
  if (!rotationLink) throw new Error("missing rotation link");
  const rotation = await verifyUserDeviceStateBundle({
    identity: chain.identity,
    progress: await progressThrough(2),
    bundle: {
      link: rotationLink,
      keyEnvelopes: keys.keyEnvelopes,
      sealedUserKeyring: keys.sealedUserKeyring,
    },
  });
  if (!rotation.ok) throw rotation.error;
  expect(
    await recoverUserKeyEpochSecrets({
      verified: rotation.value,
      deviceId: laptop.deviceId,
      secretKey: laptop.encapsulationKeyPair.secretKey,
    }),
  ).toEqual(chain.secrets);
  expect(chain.secrets).toHaveLength(2);

  // The served chain still resolves what the phone signed while active.
  const served = await (
    await fetchUserDeviceChain(alice.userId, carol.token)
  ).json();
  const verified = await verifyUserDeviceChain({
    identity: chain.identity,
    links: served.links,
  });
  if (!verified.ok) throw verified.error;
  expect(verified.value.head.keyEpoch).toBe(2);
  const signer = {
    progress: verified.value,
    deviceId: phone.deviceId,
    signingKeyFingerprint:
      verified.value.devices.find((d) => d.deviceId === phone.deviceId)
        ?.signingKeyFingerprint ?? "",
  };
  expect(
    resolveUserDeviceSigner({
      ...signer,
      stateHash: verified.value.stateHashes[1] ?? "",
    }).ok,
  ).toBe(true);
  expect(
    resolveUserDeviceSigner({
      ...signer,
      stateHash: verified.value.stateHashes[2] ?? "",
    }).ok,
  ).toBe(false);

  // The revoked phone cannot author version 4 at all, so it signs one by hand
  // over a valid successor, which the server refuses as unauthorized.
  const next = await chain.author({
    add: [generateUserDeviceKeys()],
    signer: laptop,
  });
  const { signature: _signature, ...unsigned } = next.bundle.link.state;
  const forged = await signUserDeviceState(
    {
      ...unsigned,
      signerDeviceId: phone.deviceId,
      signerKeyFingerprint: signer.signingKeyFingerprint,
    },
    phone.signingKeyPair.signingPrivateKey,
  );
  const res = await commitUserDeviceState(
    { ...next.bundle, link: { ...next.bundle.link, state: forged } },
    alice.token,
  );
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({
    code: "user_device_state_unauthorized",
  });
});

test("a successor whose signature does not verify is unauthorized", async () => {
  const next = await chain.author({
    add: [generateUserDeviceKeys()],
    signer: laptop,
  });
  const other = await chain.author({
    add: [generateUserDeviceKeys()],
    signer: laptop,
  });
  const res = await commitUserDeviceState(
    {
      ...next.bundle,
      link: {
        ...next.bundle.link,
        state: {
          ...next.bundle.link.state,
          signature: other.bundle.link.state.signature,
        },
      },
    },
    alice.token,
  );
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({
    code: "user_device_state_unauthorized",
  });
});

test("a device signing key belongs to one device of one user", async () => {
  const bobChain = chainFor(bob);
  const genesis = await bobChain.apply({
    add: [
      { ...generateUserDeviceKeys(), signingKeyPair: laptop.signingKeyPair },
    ],
  });
  const res = await commitUserDeviceState(genesis.bundle, bob.token);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "user_device_state_invalid" });
  expect(
    await (await fetchUserDeviceChain(bob.userId, alice.token)).json(),
  ).toEqual({ head: null, links: [] });
});

test("a root signing key cannot be claimed as a device key", async () => {
  const carolChain = chainFor(carol);
  // Alice's root signing key is public; carol may not enroll it as a device.
  const genesis = await carolChain.apply({
    add: [{ ...generateUserDeviceKeys(), signingKeyPair: alice.signing }],
  });
  const res = await commitUserDeviceState(genesis.bundle, carol.token);
  expect(res.status).toBe(400);
  expect(await res.json()).toMatchObject({ code: "user_device_state_invalid" });

  // Nor may a new user register a root key that a device already signs with.
  const dave = createTestUser();
  dave.signing = laptop.signingKeyPair;
  const registration = await submitRegistration(
    dave.signing.signingPublicKey,
    dave.signing.signingPrivateKey,
    dave.kem.publicKey,
  );
  expect(registration.status).toBe(409);
});

test("the root identity recovers a chain with no device left", async () => {
  expect((await commitNext({ remove: [laptop] })).status).toBe(200);
  // The session belonged to the laptop, which it had enrolled.
  expect((await fetchUserDeviceKeys(alice.token)).status).toBe(401);
  alice.token = await rootSignIn(alice);
  const response = await fetchUserDeviceKeys(alice.token);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const { keyEnvelopes, sealedUserKeyring } = await response.json();
  expect(keyEnvelopes).toHaveLength(1);
  const emptied = chain.links.at(-1);
  if (!emptied) throw new Error("missing link");
  const verified = await verifyUserDeviceStateBundle({
    identity: chain.identity,
    progress: await progressThrough(chain.links.length - 1),
    bundle: { link: emptied, keyEnvelopes, sealedUserKeyring },
  });
  if (!verified.ok) throw verified.error;
  expect(verified.value.progress.head.devices).toEqual([]);
  const recovered = await recoverUserKeyEpochSecrets({
    verified: verified.value,
    deviceId: null,
    secretKey: alice.kem.secretKey,
  });
  expect(recovered).toEqual(chain.secrets);
  expect((await commitNext({ add: [generateUserDeviceKeys()] })).status).toBe(
    200,
  );
});

test("a chain is paged in order with each page's own device keys", async () => {
  const pages: UserDeviceStateLink[][] = [];
  let afterVersion = 0;
  for (;;) {
    const page = await loadUserDeviceChainPage(db, {
      afterVersion,
      limit: 2,
      userId: alice.userId,
    });
    if (page.links.length === 0) break;
    pages.push(page.links);
    afterVersion = page.links.at(-1)?.state.version ?? afterVersion;
  }
  expect(pages.map((page) => page.length)).toEqual([2, 2, 1]);
  expect(
    await verifyUserDeviceChain({
      identity: chain.identity,
      links: pages.flat(),
    }),
  ).toEqual({
    ok: true,
    value: chain.verified,
  });
});
