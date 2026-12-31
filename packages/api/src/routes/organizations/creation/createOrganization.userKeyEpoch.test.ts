import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateUserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import {
  commitUserDeviceState,
  createOrganizationRequestBody,
  fetchUserDeviceChain,
  submitCreateOrganization,
} from "../../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../../test/helpers/registerUser";

async function rotateUserKeyEpoch(user: TestUser) {
  const chainRes = await fetchUserDeviceChain(user.userId, user.token);
  expect(chainRes.status).toBe(200);
  const served = (await chainRes.json()) as { links: UserDeviceStateLink[] };
  const identity = {
    rootRecoveryPublicKey: user.kem.publicKey,
    rootSigningPublicKey: user.signing.signingPublicKey,
    userId: user.userId,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  if (!verified.ok) throw verified.error;

  const replacementDevice = generateUserDeviceKeys();
  const nextSecret = createUserKeyEpochSecret();
  const nextEncryptionKem = deriveUserEncryptionKeyPair(nextSecret);
  const authored = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: replacementDevice.deviceId,
        encapsulationPublicKey:
          replacementDevice.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
        signingPublicKey: replacementDevice.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets: [user.userKeyEpochSecret, nextSecret],
    progress: verified.value,
    removeDeviceIds: [user.device.deviceId],
    signedAt: "2026-04-08T00:00:00.000Z",
    signer: {
      kind: "root",
      signingPrivateKey: user.signing.signingPrivateKey,
    },
  });
  const commitRes = await commitUserDeviceState(authored.bundle, user.token);
  expect(commitRes.status, await commitRes.clone().text()).toBe(200);
  const stateHash = authored.progress.stateHashes[1];
  invariant(stateHash, "expected v2 user device state hash");

  return {
    userDeviceStateHash: stateHash,
    userEncryptionKem: nextEncryptionKem,
    userKeyEpoch: authored.bundle.link.state.keyEpoch,
    userKeyEpochSecret: nextSecret,
  };
}

test("POST /organizations replays committed requests after a user-key-epoch advance and rejects fresh stale-epoch requests with 409 user_key_epoch_stale", async () => {
  const user = createTestUser();
  await registerAndAuthenticate(user);

  // 1. Commit an organization creation while user is at userKeyEpoch 1.
  const committedBody = await createOrganizationRequestBody(user);
  const initialRes = await submitCreateOrganization(user, committedBody);
  expect(initialRes.status, await initialRes.clone().text()).toBe(200);
  const committedResponse = await initialRes.json();

  // 2. Advance the user's device chain from epoch 1 -> 2 while keeping `user`
  //    locally pinned to epoch 1.
  const rotated = await rotateUserKeyEpoch(user);
  expect(rotated.userKeyEpoch).toBe(2);

  // 3. Replaying the already-committed epoch-1 request body MUST still return
  //    the stored replay response (replay checks precede live epoch validation).
  const replayRes = await submitCreateOrganization(user, committedBody);
  expect(replayRes.status, await replayRes.clone().text()).toBe(200);
  expect(await replayRes.json()).toEqual(committedResponse);

  // 4. A brand-new organization creation targeting stale epoch 1 MUST fail
  //    with 409 `user_key_epoch_stale` so the client certifies non-commit,
  //    refreshes its chain, and rebuilds the attempt.
  const staleFreshBody = await createOrganizationRequestBody(user);
  const staleRes = await submitCreateOrganization(user, staleFreshBody);
  expect(staleRes.status).toBe(409);
  expect(await staleRes.json()).toEqual({
    code: "user_key_epoch_stale",
    error: expect.stringContaining("stale user key epoch"),
  });

  // 5. After refreshing to epoch 2, a fresh organization creation succeeds.
  user.userDeviceStateHash = rotated.userDeviceStateHash;
  user.userEncryptionKem = rotated.userEncryptionKem;
  user.userKeyEpoch = rotated.userKeyEpoch;
  user.userKeyEpochSecret = rotated.userKeyEpochSecret;

  const freshBody = await createOrganizationRequestBody(user);
  const freshRes = await submitCreateOrganization(user, freshBody);
  expect(freshRes.status, await freshRes.clone().text()).toBe(200);
});
