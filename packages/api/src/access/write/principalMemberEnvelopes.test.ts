import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import {
  insertUserWithRecipientKey,
  storeGroupStateWithEnvelopes,
  wrapGroupMemberEnvelopes,
} from "../../../test/helpers/accessWrite/principalStateFixtures";
import { traceDocumentCreate } from "../../../test/helpers/documentCreateTouchFixture";
import { replacePrincipalMemberEnvelopesInTestTransaction as replaceCurrentPrincipalMemberEnvelopes } from "../../../test/helpers/principals/principalStateTransactions";
import { listCurrentPrincipalMemberEnvelopes } from "../read/principalMemberEnvelopes";

async function setupAliceAndBobGroup() {
  const signingKeys = generateSigningSeedAndKeyPair();
  const aliceUserId = crypto.randomUUID();
  const bobUserId = crypto.randomUUID();
  const groupPrincipalId = crypto.randomUUID();
  const aliceKem = generateKemSeedAndKeyPair();
  const bobKem = generateKemSeedAndKeyPair();
  const groupKem = generateKemSeedAndKeyPair();

  const aliceSigner = await insertUserWithRecipientKey(
    aliceUserId,
    aliceKem.publicKey,
    signingKeys,
  );
  // Bob is an ordinary second user. This block used to stand up a nested group
  // principal and make it a member; principals contain only users now.
  // His own signing keypair: the users table enforces a unique fingerprint.
  const bobUser = await insertUserWithRecipientKey(
    bobUserId,
    bobKem.publicKey,
    generateSigningSeedAndKeyPair(),
  );
  return {
    aliceSigner,
    aliceUserId,
    bobUser,
    bobUserId,
    groupKem,
    groupPrincipalId,
  };
}

test("replaceCurrentPrincipalMemberEnvelopes stores the current direct member wraps for a principal state", async () => {
  const {
    aliceSigner,
    aliceUserId,
    bobUser,
    bobUserId,
    groupKem,
    groupPrincipalId,
  } = await setupAliceAndBobGroup();

  const groupMembers = [{ userId: aliceUserId }, { userId: bobUserId }];
  const groupProjection = [
    { userId: bobUserId, role: "member" as const },
    { userId: aliceUserId, role: "admin" as const },
  ];
  const memberEnvelopes = await wrapGroupMemberEnvelopes(groupKem.secretKey, [
    bobUser,
    aliceSigner,
  ]);
  const storedState = await storeGroupStateWithEnvelopes({
    principalId: groupPrincipalId,
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    groupKem,
    members: groupMembers,
    projection: groupProjection,
    memberEnvelopes,
    signedAt: new Date("2026-04-07T12:05:00.000Z").toISOString(),
    signer: aliceSigner,
  });

  const { result: storedEnvelopes, queries } = await traceDocumentCreate(() =>
    replaceCurrentPrincipalMemberEnvelopes(
      {
        principalType: "group",
        principalId: groupPrincipalId,
        stateHash: storedState.stateHash,
        envelopes: memberEnvelopes,
      },
      db,
    ),
  );
  // Member recipient keys now come from `user_device_states` rather than
  // `users`.
  expect(
    queries
      .map(({ sql }) => /^select (.*) from "users" /.exec(sql)?.[1])
      .filter((columns) => columns !== undefined),
  ).toEqual([]);
  expect(
    queries.some(({ sql }) => sql.includes('from "user_device_states"')),
  ).toBe(true);

  // Envelopes come back ordered by user id. That used to be a two-level sort on
  // (member kind, id) which put a user member first regardless of its random
  // uuid; with only users left, the ids alone decide, so the expectation has to
  // sort the same way rather than pin an insertion order.
  expect(
    storedEnvelopes.map((envelope) => ({
      userId: envelope.userId,
      memberKeyFingerprint: envelope.memberKeyFingerprint,
      stateHash: envelope.stateHash,
      epoch: envelope.epoch,
    })),
  ).toEqual(
    [
      {
        userId: bobUserId,
        memberKeyFingerprint: bobUser.userEncryptionKeyFingerprint,
        stateHash: storedState.stateHash,
        epoch: 1,
      },
      {
        userId: aliceUserId,
        memberKeyFingerprint: aliceSigner.userEncryptionKeyFingerprint,
        stateHash: storedState.stateHash,
        epoch: 1,
      },
    ].sort((left, right) => (left.userId < right.userId ? -1 : 1)),
  );

  const currentStoredEnvelopes = await listCurrentPrincipalMemberEnvelopes(
    "group",
    groupPrincipalId,
    db,
  );
  expect(currentStoredEnvelopes).toHaveLength(2);
});

test("replaceCurrentPrincipalMemberEnvelopes rejects stale state hashes even when the principal epoch is unchanged", async () => {
  const {
    aliceSigner,
    aliceUserId,
    bobUser,
    bobUserId,
    groupKem,
    groupPrincipalId,
  } = await setupAliceAndBobGroup();

  const initialMemberEnvelopes = await wrapGroupMemberEnvelopes(
    groupKem.secretKey,
    [aliceSigner],
  );
  const initialState = await storeGroupStateWithEnvelopes({
    principalId: groupPrincipalId,
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    groupKem,
    members: [{ userId: aliceUserId }],
    projection: [{ userId: aliceUserId, role: "admin" as const }],
    memberEnvelopes: initialMemberEnvelopes,
    signedAt: new Date("2026-04-07T13:00:00.000Z").toISOString(),
    signer: aliceSigner,
  });

  const nextMemberEnvelopes = await wrapGroupMemberEnvelopes(
    groupKem.secretKey,
    [aliceSigner, bobUser],
  );
  const nextState = await storeGroupStateWithEnvelopes({
    principalId: groupPrincipalId,
    version: 2,
    prevStateHash: initialState.stateHash,
    keyEpoch: 1,
    groupKem,
    members: [{ userId: aliceUserId }, { userId: bobUserId }],
    projection: [
      { userId: aliceUserId, role: "admin" as const },
      { userId: bobUserId, role: "member" as const },
    ],
    memberEnvelopes: nextMemberEnvelopes,
    signedAt: new Date("2026-04-07T13:05:00.000Z").toISOString(),
    signer: aliceSigner,
  });

  await expect(
    replaceCurrentPrincipalMemberEnvelopes(
      {
        principalType: "group",
        principalId: groupPrincipalId,
        stateHash: initialState.stateHash,
        envelopes: nextMemberEnvelopes,
      },
      db,
    ),
  ).rejects.toThrow("Principal member envelopes must target the current state");

  expect(nextState.keyEpoch).toBe(1);
});
