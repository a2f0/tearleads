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

type BareUser = Awaited<ReturnType<typeof insertBareUser>>;

async function rotateBareUserKeyEpoch(user: BareUser) {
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

type GroupKem = ReturnType<typeof generateKemSeedAndKeyPair>;
type UserKey = Pick<
  BareUser["genesis"],
  | "keyEpoch"
  | "stateHash"
  | "userEncryptionKem"
  | "userEncryptionKeyFingerprint"
>;

/** The group's key wrapped to each member's user key, as their envelopes. */
async function groupKeyEnvelopes(
  groupKem: GroupKem,
  members: readonly (readonly [user: BareUser, key: UserKey])[],
) {
  const wraps = await wrapDekForRecipients(
    groupKem.secretKey,
    members.map(([, key]) => key.userEncryptionKem.publicKey),
  );
  return members.map(([user, key], index) => {
    const wrap = wraps[index];
    invariant(wrap, "expected member wrap");
    return {
      userId: user.userId,
      userDeviceStateHash: key.stateHash,
      userKeyEpoch: key.keyEpoch,
      memberKeyFingerprint: key.userEncryptionKeyFingerprint,
      kemCipherText: bytesToBase64(wrap.kemCipherText),
      wrappedKey: bytesToBase64(wrap.wrappedKey),
    };
  });
}

async function groupKeyFields(groupKem: GroupKem) {
  return {
    encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
    keyFingerprint: await toFingerprint(groupKem.publicKey),
  };
}

/** What each signed version of one group policy shares, signed by `signer`. */
async function groupPolicyBase<Member extends { readonly userId: string }>(
  groupKem: GroupKem,
  signer: BareUser,
  projection: readonly Member[],
  payload: unknown,
) {
  return {
    principalType: "group" as const,
    principalId: crypto.randomUUID(),
    keyEpoch: 1,
    ...(await groupKeyFields(groupKem)),
    members: projection.map(({ userId }) => ({ userId })),
    projection: [...projection],
    payloadCiphertext: JSON.stringify(payload),
    signerUserId: signer.userId,
    signerUserKeyFingerprint: signer.fingerprint,
    signingPrivateKey: signer.signing.signingPrivateKey,
  };
}

test("buildPrincipalMemberEnvelopeRows rejects a group envelope targeting an old userKeyEpoch with 409 state_conflict", async () => {
  const alice = await insertBareUser();
  const bob = await insertBareUser();
  const bobV2 = await rotateBareUserKeyEpoch(bob);
  expect(bobV2.keyEpoch).toBe(2);

  const groupKem = generateKemSeedAndKeyPair();
  const projection = [
    { userId: alice.userId, role: "admin" as const },
    { userId: bob.userId, role: "member" as const },
  ];
  const baseGroup = await groupPolicyBase(groupKem, alice, projection, {
    members: projection,
  });
  const staleEnvelopes = await groupKeyEnvelopes(groupKem, [
    [alice, alice.genesis],
    [bob, bob.genesis],
  ]);
  const staleState = await storePrincipalState(
    await signPrincipalStateBundle({
      ...baseGroup,
      version: 1,
      prevStateHash: null,
      memberEnvelopes: staleEnvelopes,
      signedAt: new Date("2026-04-08T00:05:00.000Z").toISOString(),
    }),
    db,
  );

  let caught: unknown;
  try {
    await replacePrincipalMemberEnvelopesInTestTransaction(
      {
        principalType: "group",
        principalId: baseGroup.principalId,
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
  const currentEnvelopes = [
    ...staleEnvelopes.slice(0, 1),
    ...(await groupKeyEnvelopes(groupKem, [[bob, bobV2]])),
  ];
  const currentState = await storePrincipalState(
    await signPrincipalStateBundle({
      ...baseGroup,
      version: 2,
      prevStateHash: staleState.stateHash,
      memberEnvelopes: currentEnvelopes,
      signedAt: new Date("2026-04-08T00:06:00.000Z").toISOString(),
    }),
    db,
  );
  const stored = await replacePrincipalMemberEnvelopesInTestTransaction(
    {
      principalType: "group",
      principalId: baseGroup.principalId,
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
  const groupKem = generateKemSeedAndKeyPair();
  const identityTrustDomain = "https://api.example.test";
  const boundMember = async <Role extends string>(
    user: BareUser,
    role: Role,
  ) => ({
    userId: user.userId,
    role,
    identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
      identityTrustDomain,
      userId: user.userId,
      signingPublicKey: user.signing.signingPublicKey,
      encapsulationPublicKey: user.kem.publicKey,
    }),
  });
  const store = (
    bundle: Awaited<ReturnType<typeof signPrincipalStateBundle>>,
  ) =>
    db.transaction((tx) =>
      storeVerifiedPrincipalPolicyInTransaction(bundle, tx, {
        identityTrustDomain,
      }),
    );
  const projection = [
    await boundMember(alice, "admin" as const),
    await boundMember(bob, "member" as const),
  ];
  const staleMembers = [
    [alice, alice.genesis],
    [bob, bob.genesis],
  ] as const;
  const initialEnvelopes = await groupKeyEnvelopes(groupKem, staleMembers);
  expect(initialEnvelopes.map(({ userKeyEpoch }) => userKeyEpoch)).toEqual([
    1, 1,
  ]);
  const baseGroup = await groupPolicyBase(groupKem, alice, projection, {
    name: "Shared",
  });
  const v1Bundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 1,
    prevStateHash: null,
    memberEnvelopes: initialEnvelopes,
    signedAt: new Date("2026-04-08T00:00:00.000Z").toISOString(),
  });
  const v1State = await store(v1Bundle);

  // Bob removes a device, advancing his userKeyEpoch to 2.
  const bobV2 = await rotateBareUserKeyEpoch(bob);
  expect(bobV2.keyEpoch).toBe(2);

  // Sharing a container with the group keeps keyEpoch=1 and carries over the
  // exact predecessor memberEnvelopes; this must succeed without 409.
  const v2GrantBundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 2,
    prevStateHash: v1State.stateHash,
    memberEnvelopes: initialEnvelopes,
    grants: [{ containerId: crypto.randomUUID(), accessLevel: "write" }],
    signedAt: new Date("2026-04-08T00:05:00.000Z").toISOString(),
  });
  const v2State = await store(v2GrantBundle);
  expect(v2State.version).toBe(2);

  // A same-key-epoch commit that replaces Bob's envelope with newly minted
  // bytes still targeting Bob's stale epoch-1 key must NOT qualify for
  // carry-over and must be rejected with 409.
  const modifiedSameEpochBundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 3,
    prevStateHash: v2State.stateHash,
    memberEnvelopes: [
      ...initialEnvelopes.slice(0, 1),
      ...(await groupKeyEnvelopes(groupKem, [[bob, bob.genesis]])),
    ],
    grants: v2GrantBundle.grants,
    signedAt: new Date("2026-04-08T00:08:00.000Z").toISOString(),
  });
  await expect(store(modifiedSameEpochBundle)).rejects.toThrow(
    "Principal member envelope user key epoch is stale",
  );

  // Rotating the group key (keyEpoch=2) while still targeting Bob's stale
  // epoch-1 key must be rejected with 409.
  const rotatedKem = generateKemSeedAndKeyPair();
  const staleRotationBundle = await signPrincipalStateBundle({
    ...baseGroup,
    version: 3,
    prevStateHash: v2State.stateHash,
    keyEpoch: 2,
    ...(await groupKeyFields(rotatedKem)),
    memberEnvelopes: await groupKeyEnvelopes(rotatedKem, staleMembers),
    grants: v2GrantBundle.grants,
    signedAt: new Date("2026-04-08T00:10:00.000Z").toISOString(),
  });
  await expect(store(staleRotationBundle)).rejects.toThrow(
    "Principal member envelope user key epoch is stale",
  );
});
