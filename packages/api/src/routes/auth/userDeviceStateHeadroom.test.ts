import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDeviceStates, userDevices } from "@tearleads/api-shared/schema";
import {
  authChallengeSigningBytes,
  authorUserDeviceState,
  createUserKeyEpochSecret,
  generateUserDeviceKeys,
  serializeKeyingCanonicalJson,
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
        descriptor: null,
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

  // First, prove version headroom independently of lifetime-device headroom:
  // build a genuinely device-signed self-removal at version 7169 (adds 0
  // devices, keyEpoch 2 <= 3584) so only the version headroom check can refuse
  // it with 403.
  const rootSelfRemoval = await authorUserDeviceState({
    addDevices: [],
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
  const { signature: _selfRemovalSig, ...selfRemovalUnsigned } =
    rootSelfRemoval.bundle.link.state;
  const deviceUnsignedAtCap = {
    ...selfRemovalUnsigned,
    signerDeviceId: alice.device.deviceId,
    signerKeyFingerprint: activeDevice.signingKeyFingerprint,
    signerKind: "device" as const,
  };
  const deviceSigningPayload = new TextEncoder().encode(
    serializeKeyingCanonicalJson({
      domain: "tearleads.keying.user-device-state-signing",
      payload: {
        ...deviceUnsignedAtCap,
        devices: deviceUnsignedAtCap.devices.map((device) => ({ ...device })),
      },
    }),
  );
  const deviceSignedAtCap = {
    ...deviceUnsignedAtCap,
    signature: bytesToBase64(
      sign(deviceSigningPayload, alice.device.signingKeyPair.signingPrivateKey),
    ),
  };
  const refusedVersion = await commitUserDeviceState(
    {
      ...rootSelfRemoval.bundle,
      link: {
        ...rootSelfRemoval.bundle.link,
        state: deviceSignedAtCap,
      },
    },
    alice.token,
  );
  expect(refusedVersion.status).toBe(403);
  expect(await refusedVersion.json()).toMatchObject({
    code: "user_device_state_unauthorized",
  });

  // Root recovery revokes the active device and enrolls a replacement into the
  // root-only headroom in a single state.
  const recovered = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: replacement.deviceId,
        encapsulationPublicKey: replacement.encapsulationKeyPair.publicKey,
        descriptor: null,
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

test("device commit rate limit isolates each device session from honest devices and root recovery", async () => {
  const bob = createTestUser();
  await registerAndAuthenticate(bob);
  const genesis = await loadVerifiedChain(bob);

  const identity = {
    userId: bob.userId,
    rootSigningPublicKey: bob.signing.signingPublicKey,
    rootRecoveryPublicKey: bob.kem.publicKey,
  };
  const honestPhone = generateUserDeviceKeys();
  const replacement = generateUserDeviceKeys();

  // Pair an honest second device (`honestPhone`) alongside `bob.device`, then
  // open separate device sessions for both.
  const paired = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: honestPhone.deviceId,
        encapsulationPublicKey: honestPhone.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
        signingPublicKey: honestPhone.signingKeyPair.signingPublicKey,
      },
    ],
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
  });
  expect((await commitUserDeviceState(paired.bundle, bob.token)).status).toBe(
    200,
  );
  const compromisedDeviceToken = await signInAsDevice(bob.device);
  const honestPhoneToken = await signInAsDevice(honestPhone);
  const afterPair = paired.progress;

  // Build tampered device, forged root, and forged honest-phone payloads sent
  // from the compromised device session: all must charge only the compromised
  // device's own bucket.
  const baseDeviceBundle = (
    await authorUserDeviceState({
      addDevices: [],
      identity,
      keyEpochSecrets: [bob.userKeyEpochSecret],
      progress: afterPair,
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
    ...baseDeviceBundle,
    keyEnvelopes: baseDeviceBundle.keyEnvelopes.slice(1),
  };
  const { signature: _sig, ...unsigned } = baseDeviceBundle.link.state;
  const forgedRootBundle = {
    ...baseDeviceBundle,
    link: {
      ...baseDeviceBundle.link,
      state: await signUserDeviceState(
        {
          ...unsigned,
          signerDeviceId: null,
          signerKeyFingerprint: afterPair.rootSigningKeyFingerprint,
          signerKind: "root",
        },
        bob.device.signingKeyPair.signingPrivateKey,
      ),
    },
  };
  const honestPhoneFp = await toFingerprint(
    honestPhone.signingKeyPair.signingPublicKey,
  );
  const forgedPhoneBundle = {
    ...baseDeviceBundle,
    link: {
      ...baseDeviceBundle.link,
      state: await signUserDeviceState(
        {
          ...unsigned,
          signerDeviceId: honestPhone.deviceId,
          signerKeyFingerprint: honestPhoneFp,
          signerKind: "device",
        },
        bob.device.signingKeyPair.signingPrivateKey,
      ),
    },
  };

  for (
    let attempt = 0;
    attempt < USER_DEVICE_STATE_COMMIT_RATE_LIMIT_MAX_REQUESTS;
    attempt += 1
  ) {
    const payload =
      attempt % 3 === 0
        ? tamperedDeviceBundle
        : attempt % 3 === 1
          ? forgedRootBundle
          : forgedPhoneBundle;
    const res = await commitUserDeviceState(payload, compromisedDeviceToken);
    expect(res.status).not.toBe(429);
  }

  // The compromised device session is now throttled.
  const throttled = await commitUserDeviceState(
    tamperedDeviceBundle,
    compromisedDeviceToken,
  );
  expect(throttled.status).toBe(429);
  expect(await throttled.json()).toEqual({
    error: "Too many device state updates; try again shortly",
  });

  // The honest second device's own session is unaffected and can revoke the
  // compromised device immediately without needing the recovery phrase.
  const epoch2 = createUserKeyEpochSecret();
  const honestRevocation = await authorUserDeviceState({
    addDevices: [],
    identity,
    keyEpochSecrets: [bob.userKeyEpochSecret, epoch2],
    progress: afterPair,
    removeDeviceIds: [bob.device.deviceId],
    signedAt: new Date().toISOString(),
    signer: {
      deviceId: honestPhone.deviceId,
      kind: "device",
      signingPrivateKey: honestPhone.signingKeyPair.signingPrivateKey,
    },
  });
  const revokedRes = await commitUserDeviceState(
    honestRevocation.bundle,
    honestPhoneToken,
  );
  expect(revokedRes.status).toBe(200);
  expect(await revokedRes.json()).toEqual({
    head: {
      stateHash: honestRevocation.progress.stateHashes.at(-1),
      userId: bob.userId,
      version: 3,
    },
  });

  // Root recovery in a root session (deviceId === null) is also isolated and
  // succeeds immediately.
  const recovery = await authorUserDeviceState({
    addDevices: [
      {
        deviceId: replacement.deviceId,
        encapsulationPublicKey: replacement.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
        signingPublicKey: replacement.signingKeyPair.signingPublicKey,
      },
    ],
    identity,
    keyEpochSecrets: [bob.userKeyEpochSecret, epoch2],
    progress: honestRevocation.progress,
    removeDeviceIds: [],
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
      version: 4,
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
});
