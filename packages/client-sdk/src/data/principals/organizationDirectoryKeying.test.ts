import { expect, test } from "bun:test";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
  unwrapDek,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { PrincipalMemberEnvelopeRequest } from "@tearleads/validators/request";
import { createPrincipalProjectionMember } from "../principalContracts/principalIdentityCommitments";
import { createTestTrustedUserIdentity } from "../trustedUserIdentity/testFixtures";
import type { UserEncryptionKeyTarget } from "../trustedUserIdentity/types";
import {
  type OrganizationDirectoryCurrentPolicy,
  organizationDirectoryKeying,
} from "./organizationDirectoryKeying";
import { principalSecretKeyMatchesState } from "./principalKeyValidation";
import { toRecipientEntries } from "./principalPolicyRecipients";

const TEST_USER_DEVICE_STATE_HASH = "a".repeat(64);

async function admin(userId: string) {
  const kem = generateKemSeedAndKeyPair();
  const keyFingerprint = await toFingerprint(kem.publicKey);
  const identity = createTestTrustedUserIdentity({
    encapsulationKeyFingerprint: keyFingerprint,
    encapsulationPublicKey: kem.publicKey,
    signingKeyFingerprint: `${userId}-signing`,
    signingPublicKey: generateSigningSeedAndKeyPair().signingPublicKey,
    userId,
  });
  const encryptionKey: UserEncryptionKeyTarget = {
    keyFingerprint,
    publicKey: kem.publicKey,
    userDeviceStateHash: TEST_USER_DEVICE_STATE_HASH,
    userId,
    userKeyEpoch: 1,
  };
  return {
    encryptionKey,
    identity,
    kem,
    member: await createPrincipalProjectionMember(identity, "admin"),
  };
}

type Admin = Awaited<ReturnType<typeof admin>>;

/**
 * A directory at epoch 3 whose envelopes wrap `wrappedSecret` (by default the
 * signed key's own secret) for `holders`.
 */
async function directory(
  holders: readonly Admin[],
  wrappedSecret?: Uint8Array,
): Promise<{
  readonly organizationKem: ReturnType<typeof generateKemSeedAndKeyPair>;
  readonly policy: OrganizationDirectoryCurrentPolicy;
}> {
  const organizationKem = generateKemSeedAndKeyPair();
  const wrapped = await wrapDekForRecipients(
    wrappedSecret ?? organizationKem.secretKey,
    holders.map((holder) => holder.kem.publicKey),
  );
  const envelopes: PrincipalMemberEnvelopeRequest[] = wrapped.map(
    (envelope, index) => ({
      kemCipherText: bytesToBase64(envelope.kemCipherText),
      memberKeyFingerprint: envelope.keyFingerprint,
      userDeviceStateHash: TEST_USER_DEVICE_STATE_HASH,
      userId: holders[index]?.identity.userId ?? "",
      userKeyEpoch: 1,
      wrappedKey: bytesToBase64(envelope.wrappedKey),
    }),
  );
  return {
    organizationKem,
    policy: {
      currentMemberEnvelopes: { envelopes },
      currentProjection: holders.map((holder) => holder.member),
      currentState: {
        encapsulationPublicKey: bytesToBase64(organizationKem.publicKey),
        keyEpoch: 3,
        keyFingerprint: await toFingerprint(organizationKem.publicKey),
      },
    },
  };
}

async function opens(
  holder: Admin,
  envelopes: readonly PrincipalMemberEnvelopeRequest[],
) {
  return unwrapDek(toRecipientEntries(envelopes), holder.kem.secretKey);
}

test("an unchanged admin projection keeps the key, epoch and envelopes", async () => {
  const [a, b] = [await admin("a"), await admin("b")];
  const { policy } = await directory([a, b]);
  const keying = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: policy,
    currentUserSecretKey: a.kem.secretKey,
    projection: [b.member, a.member],
    userEncryptionKeys: [a.encryptionKey, b.encryptionKey],
    users: [a.identity, b.identity],
  });
  expect(keying).toEqual({
    encapsulationPublicKey: policy.currentState.encapsulationPublicKey,
    keyEpoch: 3,
    keyFingerprint: policy.currentState.keyFingerprint,
    memberEnvelopes: [...policy.currentMemberEnvelopes.envelopes],
  });
});

test("an added admin is wrapped the held key; existing envelopes stay", async () => {
  const [a, b, c] = [await admin("a"), await admin("b"), await admin("c")];
  const { organizationKem, policy } = await directory([a, b]);
  const keying = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: policy,
    currentUserSecretKey: a.kem.secretKey,
    projection: [a.member, b.member, c.member],
    userEncryptionKeys: [a.encryptionKey, b.encryptionKey, c.encryptionKey],
    users: [a.identity, b.identity, c.identity],
  });
  expect(keying.keyEpoch).toBe(3);
  expect(keying.keyFingerprint).toBe(policy.currentState.keyFingerprint);
  expect(keying.memberEnvelopes.slice(0, 2)).toEqual([
    ...policy.currentMemberEnvelopes.envelopes,
  ]);
  const added = keying.memberEnvelopes.filter(
    (envelope) => envelope.userId === "c",
  );
  expect(await opens(c, added)).toEqual(organizationKem.secretKey);
});

test("growth without the held key, a removal, or a changed member rotates", async () => {
  const [a, b, c] = [await admin("a"), await admin("b"), await admin("c")];
  const { policy } = await directory([a, b]);
  const reidentified = await admin("b");
  for (const [secret, members, users] of [
    [null, [a, b, c], [a, b, c]],
    [a.kem.secretKey, [a], [a]],
    [a.kem.secretKey, [a, reidentified], [a, reidentified]],
  ] as const) {
    const keying = await organizationDirectoryKeying({
      signerUserId: "a",
      currentPolicy: policy,
      currentUserSecretKey: secret,
      projection: members.map((holder) => holder.member),
      userEncryptionKeys: users.map((holder) => holder.encryptionKey),
      users: users.map((holder) => holder.identity),
    });
    expect(keying.keyEpoch).toBe(4);
    expect(keying.keyFingerprint).not.toBe(policy.currentState.keyFingerprint);
    expect(keying.memberEnvelopes.map((envelope) => envelope.userId)).toEqual(
      members.map((holder) => holder.identity.userId),
    );
    const secretKey = await opens(members[0], keying.memberEnvelopes);
    expect(
      await principalSecretKeyMatchesState(secretKey, {
        encapsulationPublicKey: keying.encapsulationPublicKey,
        keyFingerprint: keying.keyFingerprint,
      }),
    ).toBe(true);
  }
  // A removed admin's envelope opens none of the rotated key.
  const shrunk = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: policy,
    currentUserSecretKey: a.kem.secretKey,
    projection: [a.member],
    userEncryptionKeys: [a.encryptionKey],
    users: [a.identity],
  });
  await expect(opens(b, shrunk.memberEnvelopes)).rejects.toThrow();
});

test("an envelope that opens another key rotates a kept or grown directory", async () => {
  const [a, b, c] = [await admin("a"), await admin("b"), await admin("c")];
  const { policy } = await directory(
    [a, b],
    generateKemSeedAndKeyPair().secretKey,
  );
  for (const members of [
    [a, b],
    [a, b, c],
  ]) {
    const keying = await organizationDirectoryKeying({
      signerUserId: "a",
      currentPolicy: policy,
      currentUserSecretKey: a.kem.secretKey,
      projection: members.map((holder) => holder.member),
      userEncryptionKeys: members.map((holder) => holder.encryptionKey),
      users: members.map((holder) => holder.identity),
    });
    expect(keying.keyEpoch).toBe(4);
    expect(keying.keyFingerprint).not.toBe(policy.currentState.keyFingerprint);
  }
  // Without the signer's key nothing can be checked, so the write rotates.
  const unchecked = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: policy,
    currentUserSecretKey: null,
    projection: [a.member, b.member],
    userEncryptionKeys: [a.encryptionKey, b.encryptionKey],
    users: [a.identity, b.identity],
  });
  expect(unchecked.keyEpoch).toBe(4);
});

test("a signer envelope that fails to open rotates to a key every admin opens", async () => {
  const [a, b] = [await admin("a"), await admin("b")];
  const { policy } = await directory([a, b]);
  const [signerEnvelope, ...others] = policy.currentMemberEnvelopes.envelopes;
  if (!signerEnvelope) throw new Error("Missing signer envelope");
  const tampered: OrganizationDirectoryCurrentPolicy = {
    ...policy,
    currentMemberEnvelopes: {
      envelopes: [
        { ...signerEnvelope, wrappedKey: others[0]?.wrappedKey ?? "" },
        ...others,
      ],
    },
  };
  const keying = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: tampered,
    currentUserSecretKey: a.kem.secretKey,
    projection: [a.member, b.member],
    userEncryptionKeys: [a.encryptionKey, b.encryptionKey],
    users: [a.identity, b.identity],
  });
  expect(keying.keyEpoch).toBe(4);
  for (const holder of [a, b]) {
    const secretKey = await opens(holder, keying.memberEnvelopes);
    expect(
      await principalSecretKeyMatchesState(secretKey, {
        encapsulationPublicKey: keying.encapsulationPublicKey,
        keyFingerprint: keying.keyFingerprint,
      }),
    ).toBe(true);
  }
});

test("a grown admin may not share an encapsulation key with a retained one", async () => {
  const [a, b] = [await admin("a"), await admin("b")];
  const { policy } = await directory([a, b]);
  const shared = createTestTrustedUserIdentity({
    encapsulationKeyFingerprint: a.identity.encapsulationKeyFingerprint,
    encapsulationPublicKey: a.kem.publicKey,
    signingKeyFingerprint: "c-signing",
    signingPublicKey: generateSigningSeedAndKeyPair().signingPublicKey,
    userId: "c",
  });
  await expect(
    organizationDirectoryKeying({
      signerUserId: "a",
      currentPolicy: policy,
      currentUserSecretKey: a.kem.secretKey,
      projection: [
        a.member,
        b.member,
        await createPrincipalProjectionMember(shared, "admin"),
      ],
      userEncryptionKeys: [
        a.encryptionKey,
        b.encryptionKey,
        {
          keyFingerprint: shared.encapsulationKeyFingerprint,
          publicKey: shared.encapsulationPublicKey,
          userDeviceStateHash: TEST_USER_DEVICE_STATE_HASH,
          userId: shared.userId,
          userKeyEpoch: 1,
        },
      ],
      users: [a.identity, b.identity, shared],
    }),
  ).rejects.toThrow("must not share an encapsulation key");
});

test("a kept key re-serves only the signed envelope fields", async () => {
  const [a, b] = [await admin("a"), await admin("b")];
  const { policy } = await directory([a, b]);
  const served = policy.currentMemberEnvelopes.envelopes;
  const withExtra: OrganizationDirectoryCurrentPolicy = {
    ...policy,
    currentMemberEnvelopes: {
      envelopes: served.map((envelope) =>
        Object.assign({ createdAt: "2026-11-17T00:00:00.000Z" }, envelope),
      ),
    },
  };
  const keying = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: withExtra,
    currentUserSecretKey: a.kem.secretKey,
    projection: [a.member, b.member],
    userEncryptionKeys: [a.encryptionKey, b.encryptionKey],
    users: [a.identity, b.identity],
  });
  expect(keying.keyEpoch).toBe(3);
  expect(keying.memberEnvelopes).toEqual([...served]);
  for (const envelope of keying.memberEnvelopes)
    expect(Object.keys(envelope).sort()).toEqual([
      "kemCipherText",
      "memberKeyFingerprint",
      "userDeviceStateHash",
      "userId",
      "userKeyEpoch",
      "wrappedKey",
    ]);
});

test("retained admins sharing an encapsulation key are not re-served", async () => {
  const a = await admin("a");
  const { organizationKem, policy } = await directory([a]);
  const sharedIdentity = createTestTrustedUserIdentity({
    encapsulationKeyFingerprint: a.identity.encapsulationKeyFingerprint,
    encapsulationPublicKey: a.kem.publicKey,
    signingKeyFingerprint: "b-signing",
    signingPublicKey: generateSigningSeedAndKeyPair().signingPublicKey,
    userId: "b",
  });
  const shared = await createPrincipalProjectionMember(sharedIdentity, "admin");
  const [envelope] = await wrapDekForRecipients(organizationKem.secretKey, [
    a.kem.publicKey,
  ]);
  if (!envelope) throw new Error("expected an envelope");
  const sharing: OrganizationDirectoryCurrentPolicy = {
    ...policy,
    currentMemberEnvelopes: {
      envelopes: [
        ...policy.currentMemberEnvelopes.envelopes,
        {
          kemCipherText: bytesToBase64(envelope.kemCipherText),
          memberKeyFingerprint: envelope.keyFingerprint,
          userDeviceStateHash: TEST_USER_DEVICE_STATE_HASH,
          userId: "b",
          userKeyEpoch: 1,
          wrappedKey: bytesToBase64(envelope.wrappedKey),
        },
      ],
    },
    currentProjection: [a.member, shared],
  };
  // The unchanged projection would keep the key; the shared key sends it
  // through the full re-wrap, which refuses it.
  await expect(
    organizationDirectoryKeying({
      signerUserId: "a",
      currentPolicy: sharing,
      currentUserSecretKey: a.kem.secretKey,
      projection: [a.member, shared],
      userEncryptionKeys: [
        a.encryptionKey,
        {
          keyFingerprint: sharedIdentity.encapsulationKeyFingerprint,
          publicKey: sharedIdentity.encapsulationPublicKey,
          userDeviceStateHash: TEST_USER_DEVICE_STATE_HASH,
          userId: sharedIdentity.userId,
          userKeyEpoch: 1,
        },
      ],
      users: [a.identity, sharedIdentity],
    }),
  ).rejects.toThrow("Recipient public keys must be unique");
});

test("a kept key is refused when a resolved identity breaks its commitment", async () => {
  const [a, b] = [await admin("a"), await admin("b")];
  const { policy } = await directory([a, b]);
  // The projection still commits to b's verified identity; the resolver now
  // returns another identity for b.
  const substitutedAdmin = await admin("b");
  const substituted = substitutedAdmin.identity;
  await expect(
    organizationDirectoryKeying({
      signerUserId: "a",
      currentPolicy: policy,
      currentUserSecretKey: a.kem.secretKey,
      projection: [a.member, b.member],
      userEncryptionKeys: [a.encryptionKey, substitutedAdmin.encryptionKey],
      users: [a.identity, substituted],
    }),
  ).rejects.toThrow();
});

test("rotates when a retained admin advances to a newer user key epoch", async () => {
  const [a, b] = [await admin("a"), await admin("b")];
  const { policy } = await directory([a, b]);
  const bEpoch2Kem = generateKemSeedAndKeyPair();
  const bEpoch2Target: UserEncryptionKeyTarget = {
    keyFingerprint: await toFingerprint(bEpoch2Kem.publicKey),
    publicKey: bEpoch2Kem.publicKey,
    userDeviceStateHash: "b".repeat(64),
    userId: "b",
    userKeyEpoch: 2,
  };
  let refreshed = 0;
  const keying = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: policy,
    currentUserSecretKey: a.kem.secretKey,
    projection: [a.member, b.member],
    refreshUserEncryptionKeys: async () => {
      refreshed += 1;
      return [a.encryptionKey, bEpoch2Target];
    },
    userEncryptionKeys: [a.encryptionKey, bEpoch2Target],
    users: [a.identity, b.identity],
  });
  expect(refreshed).toBe(1);
  expect(keying.keyEpoch).toBe(4);
  expect(keying.keyFingerprint).not.toBe(policy.currentState.keyFingerprint);
  const bEnvelope = keying.memberEnvelopes.find((env) => env.userId === "b");
  expect(bEnvelope?.userKeyEpoch).toBe(2);
  expect(bEnvelope?.userDeviceStateHash).toBe(
    bEpoch2Target.userDeviceStateHash,
  );
  await expect(
    unwrapDek(toRecipientEntries(keying.memberEnvelopes), bEpoch2Kem.secretKey),
  ).resolves.toBeInstanceOf(Uint8Array);
});

test("refreshes a stale local cache behind a newer served envelope instead of downgrading", async () => {
  const aEpoch1 = await admin("a");
  const aEpoch2Kem = generateKemSeedAndKeyPair();
  const aEpoch2Target: UserEncryptionKeyTarget = {
    keyFingerprint: await toFingerprint(aEpoch2Kem.publicKey),
    publicKey: aEpoch2Kem.publicKey,
    userDeviceStateHash: "c".repeat(64),
    userId: "a",
    userKeyEpoch: 2,
  };
  const organizationKem = generateKemSeedAndKeyPair();
  const [wrappedEpoch2] = await wrapDekForRecipients(
    organizationKem.secretKey,
    [aEpoch2Kem.publicKey],
  );
  if (!wrappedEpoch2) throw new Error("expected epoch-2 envelope");
  const policy: OrganizationDirectoryCurrentPolicy = {
    currentMemberEnvelopes: {
      envelopes: [
        {
          kemCipherText: bytesToBase64(wrappedEpoch2.kemCipherText),
          memberKeyFingerprint: wrappedEpoch2.keyFingerprint,
          userDeviceStateHash: aEpoch2Target.userDeviceStateHash,
          userId: "a",
          userKeyEpoch: 2,
          wrappedKey: bytesToBase64(wrappedEpoch2.wrappedKey),
        },
      ],
    },
    currentProjection: [aEpoch1.member],
    currentState: {
      encapsulationPublicKey: bytesToBase64(organizationKem.publicKey),
      keyEpoch: 3,
      keyFingerprint: await toFingerprint(organizationKem.publicKey),
    },
  };
  let refreshed = 0;
  const keying = await organizationDirectoryKeying({
    signerUserId: "a",
    currentPolicy: policy,
    currentUserSecretKey: [aEpoch2Kem.secretKey, aEpoch1.kem.secretKey],
    projection: [aEpoch1.member],
    refreshUserEncryptionKeys: async () => {
      refreshed += 1;
      return [aEpoch2Target];
    },
    userEncryptionKeys: [aEpoch1.encryptionKey],
    users: [aEpoch1.identity],
  });
  expect(refreshed).toBe(1);
  expect(keying.keyEpoch).toBe(3);
  expect(keying.keyFingerprint).toBe(policy.currentState.keyFingerprint);
  expect(keying.memberEnvelopes[0]?.userKeyEpoch).toBe(2);
});
