import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userDeviceStates, users } from "@tearleads/api-shared/schema";
import {
  authorUserDeviceState,
  computeUserIdentityBundleFingerprint,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
  PrincipalPolicyValidationError,
  toFingerprint,
  verifyUserDeviceChain,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { seedGenesisUserDeviceState } from "../../../../test/helpers/auth/userDeviceStateFixtures";
import {
  signPrincipalStateBundle,
  storePrincipalState,
} from "../../../../test/helpers/principalState";
import { replacePrincipalMemberEnvelopesInTestTransaction } from "../../../../test/helpers/principals/principalStateTransactions";
import {
  loadCurrentUserDeviceHeads,
  loadUserDeviceStatesByHash,
  userDeviceStateRefKey,
} from "../../../access/read/userDeviceHeads";
import { toPrincipalPolicyError } from "../shared";
import { storeVerifiedPrincipalPolicyInTransaction } from "../storeVerifiedPrincipalPolicy";

async function insertBareUser() {
  const userId = crypto.randomUUID();
  const signing = generateSigningSeedAndKeyPair();
  const kem = generateKemSeedAndKeyPair();
  const fingerprint = await toFingerprint(signing.signingPublicKey);
  await db.insert(users).values({
    id: userId,
    fingerprint,
    signingPublicKey: bytesToBase64(signing.signingPublicKey),
    encapsulationPublicKey: bytesToBase64(kem.publicKey),
    encapsulationKeyFingerprint: await toFingerprint(kem.publicKey),
    defaultOrganizationId: crypto.randomUUID(),
  });
  const genesis = await seedGenesisUserDeviceState({
    userId,
    signingPublicKey: signing.signingPublicKey,
    signingPrivateKey: signing.signingPrivateKey,
    encapsulationPublicKey: kem.publicKey,
  });
  return { fingerprint, genesis, kem, signing, userId };
}

async function rotateBareUserKeyEpoch(
  user: Awaited<ReturnType<typeof insertBareUser>>,
) {
  const [genesisRow] = await db
    .select()
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, user.userId))
    .limit(1);
  invariant(genesisRow, "expected genesis user device state");
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const verifiedV1 = await verifyUserDeviceChain({
    identity,
    links: [
      {
        state: genesisRow.state,
        addedDeviceKeys: [
          {
            deviceId: user.genesis.device.deviceId,
            signingPublicKey: bytesToBase64(
              user.genesis.device.signingKeyPair.signingPublicKey,
            ),
            encapsulationPublicKey: bytesToBase64(
              user.genesis.device.encapsulationKeyPair.publicKey,
            ),
          },
        ],
        userEncryptionPublicKey: genesisRow.userEncryptionPublicKey,
      },
    ],
  });
  if (!verifiedV1.ok) throw verifiedV1.error;

  const replacementDevice = generateUserDeviceKeys();
  const nextSecret = createUserKeyEpochSecret();
  const nextEncryptionKem = deriveUserEncryptionKeyPair(nextSecret);
  const authored = await authorUserDeviceState({
    identity,
    progress: verifiedV1.value,
    addDevices: [
      {
        deviceId: replacementDevice.deviceId,
        signingPublicKey: replacementDevice.signingKeyPair.signingPublicKey,
        encapsulationPublicKey:
          replacementDevice.encapsulationKeyPair.publicKey,
        descriptor: null,
        label: null,
      },
    ],
    removeDeviceIds: [user.genesis.device.deviceId],
    keyEpochSecrets: [user.genesis.userKeyEpochSecret, nextSecret],
    signer: {
      kind: "root",
      signingPrivateKey: user.signing.signingPrivateKey,
    },
    signedAt: new Date("2026-04-08T00:00:00.000Z").toISOString(),
  });
  const stateHash = authored.progress.stateHashes[1];
  invariant(stateHash, "expected v2 user device state hash");
  const userEncryptionKeyFingerprint = await toFingerprint(
    nextEncryptionKem.publicKey,
  );
  await db.insert(userDeviceStates).values({
    userId: user.userId,
    version: authored.bundle.link.state.version,
    stateHash,
    prevStateHash: genesisRow.stateHash,
    keyEpoch: authored.bundle.link.state.keyEpoch,
    userEncryptionKeyFingerprint,
    userEncryptionPublicKey: bytesToBase64(nextEncryptionKem.publicKey),
    state: authored.bundle.link.state,
    keyEnvelopes: authored.bundle.keyEnvelopes,
    sealedUserKeyring: authored.bundle.sealedUserKeyring,
  });

  return {
    keyEpoch: authored.bundle.link.state.keyEpoch,
    stateHash,
    userEncryptionKem: nextEncryptionKem,
    userEncryptionKeyFingerprint,
  };
}

test("buildPrincipalMemberEnvelopeRows rejects a group envelope targeting an old userKeyEpoch with 409 state_conflict", async () => {
  const alice = await insertBareUser();
  const bob = await insertBareUser();
  const bobV2 = await rotateBareUserKeyEpoch(bob);
  expect(bobV2.keyEpoch).toBe(2);

  const groupPrincipalId = crypto.randomUUID();
  const groupKem = generateKemSeedAndKeyPair();
  const projection = [
    { userId: alice.userId, role: "admin" as const },
    { userId: bob.userId, role: "member" as const },
  ];
  const [aliceWrap, staleBobWrap] = await wrapDekForRecipients(
    groupKem.secretKey,
    [
      alice.genesis.userEncryptionKem.publicKey,
      bob.genesis.userEncryptionKem.publicKey,
    ],
  );
  invariant(aliceWrap && staleBobWrap, "expected member wraps");

  const staleEnvelopes = [
    {
      userId: alice.userId,
      userDeviceStateHash: alice.genesis.stateHash,
      userKeyEpoch: alice.genesis.keyEpoch,
      memberKeyFingerprint: alice.genesis.userEncryptionKeyFingerprint,
      kemCipherText: bytesToBase64(aliceWrap.kemCipherText),
      wrappedKey: bytesToBase64(aliceWrap.wrappedKey),
    },
    {
      userId: bob.userId,
      userDeviceStateHash: bob.genesis.stateHash,
      userKeyEpoch: bob.genesis.keyEpoch,
      memberKeyFingerprint: bob.genesis.userEncryptionKeyFingerprint,
      kemCipherText: bytesToBase64(staleBobWrap.kemCipherText),
      wrappedKey: bytesToBase64(staleBobWrap.wrappedKey),
    },
  ];
  const staleState = await storePrincipalState(
    await signPrincipalStateBundle({
      principalType: "group",
      principalId: groupPrincipalId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
      keyFingerprint: await toFingerprint(groupKem.publicKey),
      members: projection.map(({ userId }) => ({ userId })),
      memberEnvelopes: staleEnvelopes,
      projection,
      payloadCiphertext: JSON.stringify({ members: projection }),
      signedAt: new Date("2026-04-08T00:05:00.000Z").toISOString(),
      signerUserId: alice.userId,
      signerUserKeyFingerprint: alice.fingerprint,
      signingPrivateKey: alice.signing.signingPrivateKey,
    }),
    db,
  );

  let caught: unknown;
  try {
    await replacePrincipalMemberEnvelopesInTestTransaction(
      {
        principalType: "group",
        principalId: groupPrincipalId,
        stateHash: staleState.stateHash,
        envelopes: staleEnvelopes,
      },
      db,
    );
  } catch (error) {
    caught = error;
  }

  expect(caught).toBeInstanceOf(PrincipalPolicyValidationError);
  expect(caught).toMatchObject({
    code: "state_conflict",
    message: `Principal member envelope fingerprint mismatch for ${bob.userId}`,
  });
  expect(toPrincipalPolicyError(caught)).toMatchObject({ status: 409 });

  // Wrapping to Bob's current v2 userKeyEpoch succeeds on the next state.
  const [freshBobWrap] = await wrapDekForRecipients(groupKem.secretKey, [
    bobV2.userEncryptionKem.publicKey,
  ]);
  invariant(freshBobWrap, "expected fresh Bob wrap");
  const firstStaleEnvelope = staleEnvelopes[0];
  invariant(firstStaleEnvelope, "expected Alice stale envelope");
  const currentEnvelopes = [
    firstStaleEnvelope,
    {
      userId: bob.userId,
      userDeviceStateHash: bobV2.stateHash,
      userKeyEpoch: bobV2.keyEpoch,
      memberKeyFingerprint: bobV2.userEncryptionKeyFingerprint,
      kemCipherText: bytesToBase64(freshBobWrap.kemCipherText),
      wrappedKey: bytesToBase64(freshBobWrap.wrappedKey),
    },
  ];
  const currentState = await storePrincipalState(
    await signPrincipalStateBundle({
      principalType: "group",
      principalId: groupPrincipalId,
      version: 2,
      prevStateHash: staleState.stateHash,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
      keyFingerprint: await toFingerprint(groupKem.publicKey),
      members: projection.map(({ userId }) => ({ userId })),
      memberEnvelopes: currentEnvelopes,
      projection,
      payloadCiphertext: JSON.stringify({ members: projection }),
      signedAt: new Date("2026-04-08T00:06:00.000Z").toISOString(),
      signerUserId: alice.userId,
      signerUserKeyFingerprint: alice.fingerprint,
      signingPrivateKey: alice.signing.signingPrivateKey,
    }),
    db,
  );
  const stored = await replacePrincipalMemberEnvelopesInTestTransaction(
    {
      principalType: "group",
      principalId: groupPrincipalId,
      stateHash: currentState.stateHash,
      envelopes: currentEnvelopes,
    },
    db,
  );
  expect(stored).toHaveLength(2);
  expect(
    stored.find((envelope) => envelope.userId === bob.userId)?.userKeyEpoch,
  ).toBe(2);
});

test("loadCurrentUserDeviceHeads and loadUserDeviceStatesByHash correlate epoch keys per user on v2 without epoch change", async () => {
  const alice = await insertBareUser();
  const bob = await insertBareUser();
  const [bobV1] = await db
    .select()
    .from(userDeviceStates)
    .where(eq(userDeviceStates.userId, bob.userId))
    .limit(1);
  invariant(bobV1, "expected bob genesis user device state");
  const v2StateHash = "b".repeat(64);
  await db.insert(userDeviceStates).values({
    userId: bob.userId,
    version: 2,
    stateHash: v2StateHash,
    prevStateHash: bobV1.stateHash,
    keyEpoch: bobV1.keyEpoch,
    userEncryptionKeyFingerprint: bobV1.userEncryptionKeyFingerprint,
    userEncryptionPublicKey: null,
    state: bobV1.state,
    keyEnvelopes: bobV1.keyEnvelopes,
    sealedUserKeyring: null,
  });

  const heads = await loadCurrentUserDeviceHeads(db, [
    alice.userId,
    bob.userId,
  ]);
  expect(heads.get(bob.userId)?.userEncryptionPublicKey).toBe(
    bytesToBase64(bob.genesis.userEncryptionKem.publicKey),
  );
  expect(heads.get(alice.userId)?.userEncryptionPublicKey).toBe(
    bytesToBase64(alice.genesis.userEncryptionKem.publicKey),
  );

  const cited = await loadUserDeviceStatesByHash(db, [
    { userId: bob.userId, stateHash: v2StateHash },
  ]);
  expect(
    cited.get(userDeviceStateRefKey(bob.userId, v2StateHash))
      ?.userEncryptionPublicKey,
  ).toBe(bytesToBase64(bob.genesis.userEncryptionKem.publicKey));
});

test("unchanged-epoch principal policy grant update carries over stale member envelopes after device removal", async () => {
  const alice = await insertBareUser();
  const bob = await insertBareUser();
  const groupPrincipalId = crypto.randomUUID();
  const groupKem = generateKemSeedAndKeyPair();
  const identityTrustDomain = "https://api.example.test";
  const projection = [
    {
      userId: alice.userId,
      role: "admin" as const,
      identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
        identityTrustDomain,
        userId: alice.userId,
        signingPublicKey: alice.signing.signingPublicKey,
        encapsulationPublicKey: alice.kem.publicKey,
      }),
    },
    {
      userId: bob.userId,
      role: "member" as const,
      identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
        identityTrustDomain,
        userId: bob.userId,
        signingPublicKey: bob.signing.signingPublicKey,
        encapsulationPublicKey: bob.kem.publicKey,
      }),
    },
  ];
  const [aliceWrap, bobWrap] = await wrapDekForRecipients(groupKem.secretKey, [
    alice.genesis.userEncryptionKem.publicKey,
    bob.genesis.userEncryptionKem.publicKey,
  ]);
  invariant(aliceWrap && bobWrap, "expected member wraps");
  const initialEnvelopes = [
    {
      userId: alice.userId,
      userDeviceStateHash: alice.genesis.stateHash,
      userKeyEpoch: 1,
      memberKeyFingerprint: alice.genesis.userEncryptionKeyFingerprint,
      kemCipherText: bytesToBase64(aliceWrap.kemCipherText),
      wrappedKey: bytesToBase64(aliceWrap.wrappedKey),
    },
    {
      userId: bob.userId,
      userDeviceStateHash: bob.genesis.stateHash,
      userKeyEpoch: 1,
      memberKeyFingerprint: bob.genesis.userEncryptionKeyFingerprint,
      kemCipherText: bytesToBase64(bobWrap.kemCipherText),
      wrappedKey: bytesToBase64(bobWrap.wrappedKey),
    },
  ];
  const baseGroup = {
    principalType: "group" as const,
    principalId: groupPrincipalId,
    encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
    keyFingerprint: await toFingerprint(groupKem.publicKey),
    members: projection.map(({ userId }) => ({ userId })),
    projection,
    payloadCiphertext: JSON.stringify({ name: "Shared" }),
    signerUserId: alice.userId,
    signerUserKeyFingerprint: alice.fingerprint,
    signingPrivateKey: alice.signing.signingPrivateKey,
  };
  const v1Bundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    memberEnvelopes: initialEnvelopes,
    signedAt: new Date("2026-04-08T00:00:00.000Z").toISOString(),
  });
  const v1State = await db.transaction((tx) =>
    storeVerifiedPrincipalPolicyInTransaction(v1Bundle, tx, {
      identityTrustDomain: "https://api.example.test",
    }),
  );

  // Bob removes a device, advancing his userKeyEpoch to 2.
  const bobV2 = await rotateBareUserKeyEpoch(bob);
  expect(bobV2.keyEpoch).toBe(2);

  // Sharing a container with the group keeps keyEpoch=1 and carries over the
  // exact predecessor memberEnvelopes; this must succeed without 409.
  const v2GrantBundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 2,
    prevStateHash: v1State.stateHash,
    keyEpoch: 1,
    memberEnvelopes: initialEnvelopes,
    grants: [{ containerId: crypto.randomUUID(), accessLevel: "write" }],
    signedAt: new Date("2026-04-08T00:05:00.000Z").toISOString(),
  });
  const v2State = await db.transaction((tx) =>
    storeVerifiedPrincipalPolicyInTransaction(v2GrantBundle, tx, {
      identityTrustDomain: "https://api.example.test",
    }),
  );
  expect(v2State.version).toBe(2);

  // A same-key-epoch commit that replaces Bob's envelope with newly minted
  // bytes still targeting Bob's stale epoch-1 key must NOT qualify for
  // carry-over and must be rejected with 409.
  const [freshStaleBobWrap] = await wrapDekForRecipients(groupKem.secretKey, [
    bob.genesis.userEncryptionKem.publicKey,
  ]);
  invariant(freshStaleBobWrap, "expected fresh stale bob wrap");
  const modifiedSameEpochBundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 3,
    prevStateHash: v2State.stateHash,
    keyEpoch: 1,
    memberEnvelopes: [
      initialEnvelopes[0] as NonNullable<(typeof initialEnvelopes)[number]>,
      {
        userId: bob.userId,
        userDeviceStateHash: bob.genesis.stateHash,
        userKeyEpoch: 1,
        memberKeyFingerprint: bob.genesis.userEncryptionKeyFingerprint,
        kemCipherText: bytesToBase64(freshStaleBobWrap.kemCipherText),
        wrappedKey: bytesToBase64(freshStaleBobWrap.wrappedKey),
      },
    ],
    grants: v2GrantBundle.grants,
    signedAt: new Date("2026-04-08T00:08:00.000Z").toISOString(),
  });
  await expect(
    db.transaction((tx) =>
      storeVerifiedPrincipalPolicyInTransaction(modifiedSameEpochBundle, tx, {
        identityTrustDomain: "https://api.example.test",
      }),
    ),
  ).rejects.toThrow("Principal member envelope user key epoch is stale");

  // Rotating the group key (keyEpoch=2) while still targeting Bob's stale
  // epoch-1 key must be rejected with 409.
  const rotatedKem = generateKemSeedAndKeyPair();
  const [rotAliceWrap, staleRotBobWrap] = await wrapDekForRecipients(
    rotatedKem.secretKey,
    [
      alice.genesis.userEncryptionKem.publicKey,
      bob.genesis.userEncryptionKem.publicKey,
    ],
  );
  invariant(rotAliceWrap && staleRotBobWrap, "expected rotated wraps");
  const staleRotationBundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 3,
    prevStateHash: v2State.stateHash,
    keyEpoch: 2,
    encapsulationPublicKey: bytesToBase64(rotatedKem.publicKey),
    keyFingerprint: await toFingerprint(rotatedKem.publicKey),
    memberEnvelopes: [
      {
        userId: alice.userId,
        userDeviceStateHash: alice.genesis.stateHash,
        userKeyEpoch: 1,
        memberKeyFingerprint: alice.genesis.userEncryptionKeyFingerprint,
        kemCipherText: bytesToBase64(rotAliceWrap.kemCipherText),
        wrappedKey: bytesToBase64(rotAliceWrap.wrappedKey),
      },
      {
        userId: bob.userId,
        userDeviceStateHash: bob.genesis.stateHash,
        userKeyEpoch: 1,
        memberKeyFingerprint: bob.genesis.userEncryptionKeyFingerprint,
        kemCipherText: bytesToBase64(staleRotBobWrap.kemCipherText),
        wrappedKey: bytesToBase64(staleRotBobWrap.wrappedKey),
      },
    ],
    grants: v2GrantBundle.grants,
    signedAt: new Date("2026-04-08T00:10:00.000Z").toISOString(),
  });
  await expect(
    db.transaction((tx) =>
      storeVerifiedPrincipalPolicyInTransaction(staleRotationBundle, tx, {
        identityTrustDomain: "https://api.example.test",
      }),
    ),
  ).rejects.toThrow("Principal member envelope user key epoch is stale");
});
