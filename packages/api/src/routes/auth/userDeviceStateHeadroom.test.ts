import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import {
  authChallengeSigningBytes,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateUserDeviceKeys,
  sign,
  toFingerprint,
  type UserDeviceChainProgress,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { signUserDeviceState } from "@tearleads/crypto/user-device-state-test-fixtures";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES,
} from "@tearleads/validators/util";
import { eq, sql } from "drizzle-orm";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
  requestChallenge,
  submitVerify,
} from "../../../test/helpers/api";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS } from "../../services/auth/userDeviceState";

async function loadVerifiedChain(
  user: TestUser,
): Promise<UserDeviceChainProgress> {
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const res = await fetchUserDeviceChain(user.userId, user.token);
  expect(res.status).toBe(200);
  const { links } = (await res.json()) as { links: UserDeviceStateLink[] };
  const verified = await verifyUserDeviceChain({ identity, links });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

async function signInAsDevice(device: TestUser["device"]): Promise<string> {
  const fingerprint = await toFingerprint(
    device.signingKeyPair.signingPublicKey,
  );
  const challenged = await requestChallenge(fingerprint);
  expect(challenged.status).toBe(200);
  const { challenge } = (await challenged.json()) as { challenge: string };
  const verified = await submitVerify(
    fingerprint,
    sign(
      authChallengeSigningBytes({
        apiOrigin: "http://localhost",
        challengeHex: challenge,
        fingerprint,
      }),
      device.signingKeyPair.signingPrivateKey,
    ),
  );
  expect(verified.status).toBe(200);
  const { token } = (await verified.json()) as { token: string };
  return token;
}

test("API refuses device-signed commits past soft caps and allows root recovery in headroom", async () => {
  const alice = createTestUser();
  await registerAndAuthenticate(alice);
  const genesis = await loadVerifiedChain(alice);
  const [activeDevice] = genesis.devices;
  if (!activeDevice) throw new Error("missing genesis device");

  // Fill lifetime devices up to the device-signed cap (896 total).
  const userHexPrefix = alice.userId.replaceAll("-", "");
  const retiredCount =
    MAX_DEVICE_SIGNED_USER_LIFETIME_DEVICES - genesis.devices.length;
  const retiredRows = Array.from({ length: retiredCount }, (_, index) => ({
    addedAt: activeDevice.addedAt,
    addedVersion: 1,
    deviceId: crypto.randomUUID(),
    encapsulationKeyFingerprint: `${userHexPrefix}a${index.toString(16).padStart(31, "0")}`,
    encapsulationPublicKey: "",
    removedVersion: 1,
    signingKeyFingerprint: `${userHexPrefix}b${index.toString(16).padStart(31, "0")}`,
    signingPublicKey: "",
    userId: alice.userId,
  }));
  await db.insert(userDevices).values(retiredRows);

  const identity = {
    userId: alice.userId,
    rootSigningPublicKey: alice.signing.signingPublicKey,
    rootRecoveryPublicKey: alice.kem.publicKey,
  };
  const replacement = generateUserDeviceKeys();

  // Build a structurally valid device-signed v2 bundle (ignoring the retired
  // rows locally) so it reaches the API's transition verifier.
  const deviceSignedAdd = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: replacement.deviceId,
        encapsulationPublicKey: replacement.encapsulationKeyPair.publicKey,
        label: null,
        signingPublicKey: replacement.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets: [alice.userKeyEpochSecret],
    progress: genesis,
    removeDeviceIds: [],
    signedAt: new Date().toISOString(),
    signer: {
      deviceId: alice.device.deviceId,
      kind: "device",
      signingPrivateKey: alice.device.signingKeyPair.signingPrivateKey,
    },
  });
  const refusedLifetime = await commitUserDeviceState(
    deviceSignedAdd.bundle,
    alice.token,
  );
  expect(refusedLifetime.status).toBe(403);
  expect(await refusedLifetime.json()).toMatchObject({
    code: "user_device_state_unauthorized",
  });

  // Also advance stored chain versions up to the device-signed version cap so
  // we verify both version headroom refusal (device) and recovery (root).
  const [headRow] = await db
    .select()
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, alice.userId))
    .limit(1);
  if (!headRow) throw new Error("missing genesis state row");
  const headStateAtCap = {
    ...headRow.state,
    prevStateHash: "c".repeat(64),
    version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
  };
  const headHashAtCap = "d".repeat(64);
  await db.execute(sql`
    insert into user_device_states (
      user_id,
      version,
      state_hash,
      prev_state_hash,
      key_epoch,
      user_encryption_key_fingerprint,
      user_encryption_public_key,
      state,
      key_envelopes,
      sealed_user_keyring
    )
    select
      ${alice.userId},
      v,
      case
        when v = ${MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION} then ${headHashAtCap}
        else ${userHexPrefix} || lpad(to_hex(v), 32, '0')
      end,
      ${userHexPrefix} || lpad(to_hex(v - 1), 32, '0'),
      1,
      ${headRow.userEncryptionKeyFingerprint},
      null,
      ${JSON.stringify(headStateAtCap)}::jsonb,
      null,
      null
    from generate_series(2, ${MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION}) as v
  `);

  const progressAtCaps: UserDeviceChainProgress = {
    ...genesis,
    devices: [
      ...retiredRows.map(({ userId: _userId, ...device }) => device),
      ...genesis.devices,
    ],
    head: {
      ...genesis.head,
      prevStateHash: headStateAtCap.prevStateHash,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION,
    },
    stateHashes: Array.from(
      { length: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION },
      (_, index) =>
        index === MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION - 1
          ? headHashAtCap
          : `${userHexPrefix}${(index + 1).toString(16).padStart(32, "0")}`,
    ),
  };

  // Root recovery revokes the active device and enrolls a replacement into the
  // root-only headroom in a single state.
  const recovered = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: replacement.deviceId,
        encapsulationPublicKey: replacement.encapsulationKeyPair.publicKey,
        label: null,
        signingPublicKey: replacement.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets: [alice.userKeyEpochSecret, createUserKeyEpochSecret()],
    progress: progressAtCaps,
    removeDeviceIds: [alice.device.deviceId],
    signedAt: new Date().toISOString(),
    signer: {
      kind: "root",
      signingPrivateKey: alice.signing.signingPrivateKey,
    },
  });

  // A forged device-signed variant at MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1
  // is refused with 403 before accepting the root recovery.
  const deviceHeader = {
    ...recovered.bundle.link.state,
    signerDeviceId: alice.device.deviceId,
    signerKeyFingerprint: activeDevice.signingKeyFingerprint,
    signerKind: "device" as const,
  };
  const refusedVersion = await commitUserDeviceState(
    {
      ...recovered.bundle,
      link: {
        ...recovered.bundle.link,
        state: deviceHeader,
      },
    },
    alice.token,
  );
  expect(refusedVersion.status).toBe(403);
  expect(await refusedVersion.json()).toMatchObject({
    code: "user_device_state_unauthorized",
  });

  // The root-signed recovery succeeds inside the reserved headroom.
  const commitRes = await commitUserDeviceState(recovered.bundle, alice.token);
  expect(commitRes.status).toBe(200);
  expect(await commitRes.json()).toEqual({
    head: {
      stateHash: recovered.progress.stateHashes.at(-1),
      userId: alice.userId,
      version: MAX_DEVICE_SIGNED_USER_DEVICE_STATE_VERSION + 1,
    },
  });
});

test("device commit rate limit is isolated from root-session recovery", async () => {
  const bob = createTestUser();
  await registerAndAuthenticate(bob);
  const genesis = await loadVerifiedChain(bob);
  const deviceToken = await signInAsDevice(bob.device);

  const identity = {
    userId: bob.userId,
    rootSigningPublicKey: bob.signing.signingPublicKey,
    rootRecoveryPublicKey: bob.kem.publicKey,
  };
  const replacement = generateUserDeviceKeys();

  // Build one stale-head bundle and one forged root-signed bundle from the
  // compromised device session to fill the device rate-limit bucket.
  const staleBundle = (
    await authorUserDeviceState({
      addDevices: [],
      identity,
      keyEpochSecrets: [bob.userKeyEpochSecret],
      progress: genesis,
      removeDeviceIds: [],
      signedAt: new Date().toISOString(),
      signer: {
        deviceId: bob.device.deviceId,
        kind: "device",
        signingPrivateKey: bob.device.signingKeyPair.signingPrivateKey,
      },
    })
  ).bundle;
  const tamperedDeviceBundle = {
    ...staleBundle,
    keyEnvelopes: staleBundle.keyEnvelopes.slice(1),
  };
  const { signature: _sig, ...unsigned } = staleBundle.link.state;
  const forgedRootState = await signUserDeviceState(
    {
      ...unsigned,
      signerDeviceId: null,
      signerKeyFingerprint: genesis.rootSigningKeyFingerprint,
      signerKind: "root",
    },
    bob.device.signingKeyPair.signingPrivateKey,
  );
  const forgedRootBundle = {
    ...staleBundle,
    link: { ...staleBundle.link, state: forgedRootState },
  };

  for (
    let attempt = 0;
    attempt < USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS;
    attempt += 1
  ) {
    // Alternate normal device commits and forged root commits from the device
    // session: both must count against the device bucket, never the root bucket.
    const payload = attempt % 2 === 0 ? tamperedDeviceBundle : forgedRootBundle;
    const res = await commitUserDeviceState(payload, deviceToken);
    expect(res.status).not.toBe(429);
  }

  // The compromised device session is now throttled.
  const throttled = await commitUserDeviceState(
    tamperedDeviceBundle,
    deviceToken,
  );
  expect(throttled.status).toBe(429);
  expect(await throttled.json()).toEqual({
    error: "Too many device state updates; try again shortly",
  });

  // A root session (deviceId === null) submitting a root-signed recovery state
  // still succeeds immediately and revokes the compromised device.
  const recovery = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: replacement.deviceId,
        encapsulationPublicKey: replacement.encapsulationKeyPair.publicKey,
        label: null,
        signingPublicKey: replacement.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets: [bob.userKeyEpochSecret, createUserKeyEpochSecret()],
    progress: genesis,
    removeDeviceIds: [bob.device.deviceId],
    signedAt: new Date().toISOString(),
    signer: {
      kind: "root",
      signingPrivateKey: bob.signing.signingPrivateKey,
    },
  });
  const recoveredRes = await commitUserDeviceState(recovery.bundle, bob.token);
  expect(recoveredRes.status).toBe(200);
  expect(await recoveredRes.json()).toEqual({
    head: {
      stateHash: recovery.progress.stateHashes.at(-1),
      userId: bob.userId,
      version: 2,
    },
  });

  // The root bucket itself still enforces its own ceiling against floods.
  for (
    let attempt = 1;
    attempt < USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS;
    attempt += 1
  ) {
    const retry = await commitUserDeviceState(recovery.bundle, bob.token);
    expect(retry.status).toBe(200);
  }
  const rootThrottled = await commitUserDeviceState(recovery.bundle, bob.token);
  expect(rootThrottled.status).toBe(429);
  expect(
    bytesToBase64(replacement.signingKeyPair.signingPublicKey).length,
  ).toBeGreaterThan(0);
});
