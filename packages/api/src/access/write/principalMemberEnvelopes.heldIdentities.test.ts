import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { traceDocumentCreate } from "../../../test/helpers/documentCreateTouchFixture";
import {
  signPrincipalStateBundle,
  storePrincipalState,
} from "../../../test/helpers/principalState";
import { listRegisteredUserIdentityKeys } from "../read/principalIdentityBundles";
import { replaceCurrentPrincipalMemberEnvelopesInTransaction } from "./principalMemberEnvelopes";

const recipientColumns =
  '"id", "encapsulation_public_key", "encapsulation_key_fingerprint"';

/** Each `users` select among the traced statements: its columns and binds. */
function usersSelects(
  queries: readonly {
    readonly sql: string;
    readonly params: readonly unknown[];
  }[],
) {
  return queries.flatMap(({ params, sql }) => {
    const columns = /^select (.*) from "users" /.exec(sql)?.[1];
    return columns === undefined ? [] : [{ columns, params }];
  });
}

/** A stored two-member group state and the envelopes that replace its wraps. */
async function groupFixture() {
  const groupKem = generateKemSeedAndKeyPair();
  const members = await Promise.all(
    ["admin" as const, "member" as const].map(async (role) => {
      const userId = crypto.randomUUID();
      const kem = generateKemSeedAndKeyPair();
      const signing = generateSigningSeedAndKeyPair();
      const fingerprint = await toFingerprint(signing.signingPublicKey);
      const memberKeyFingerprint = await toFingerprint(kem.publicKey);
      await db.insert(users).values({
        defaultOrganizationId: crypto.randomUUID(),
        encapsulationKeyFingerprint: memberKeyFingerprint,
        encapsulationPublicKey: bytesToBase64(kem.publicKey),
        fingerprint,
        id: userId,
        signingPublicKey: bytesToBase64(signing.signingPublicKey),
      });
      return { fingerprint, kem, memberKeyFingerprint, role, signing, userId };
    }),
  );
  const [admin] = members;
  if (!admin) throw new Error("Missing admin fixture");
  const wraps = await wrapDekForRecipients(
    groupKem.secretKey,
    members.map((member) => member.kem.publicKey),
  );
  const envelopes = members.map((member, index) => {
    const wrap = wraps[index];
    if (!wrap) throw new Error("Missing wrapped secret entry");
    return {
      kemCipherText: bytesToBase64(wrap.kemCipherText),
      memberKeyFingerprint: member.memberKeyFingerprint,
      userId: member.userId,
      wrappedKey: bytesToBase64(wrap.wrappedKey),
    };
  });
  const projection = members.map(({ role, userId }) => ({ role, userId }));
  const principalId = crypto.randomUUID();
  const state = await storePrincipalState(
    await signPrincipalStateBundle({
      encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
      keyEpoch: 1,
      keyFingerprint: await toFingerprint(groupKem.publicKey),
      memberEnvelopes: envelopes,
      members: members.map(({ userId }) => ({ userId })),
      payloadCiphertext: JSON.stringify({ members: projection }),
      prevStateHash: null,
      principalId,
      principalType: "group",
      projection,
      signedAt: new Date("2026-04-07T12:05:00.000Z").toISOString(),
      signerUserId: admin.userId,
      signerUserKeyFingerprint: admin.fingerprint,
      signingPrivateKey: admin.signing.signingPrivateKey,
      version: 1,
    }),
    db,
  );
  return {
    input: {
      envelopes,
      principalId,
      principalType: "group" as const,
      stateHash: state.stateHash,
    },
    userIds: members.map(({ userId }) => userId),
  };
}

/** Replace the wraps in a transaction that first read `heldUserIds` whole. */
async function replaceHolding(
  fixture: Awaited<ReturnType<typeof groupFixture>>,
  heldUserIds: readonly string[],
) {
  return db.transaction(async (tx) => {
    await listRegisteredUserIdentityKeys(tx, heldUserIds);
    const { queries, result } = await traceDocumentCreate(() =>
      replaceCurrentPrincipalMemberEnvelopesInTransaction(fixture.input, tx),
    );
    return { stored: result, usersSelects: usersSelects(queries) };
  });
}

/** The stored envelopes' members, and those the fixture submitted. */
function membersOf(
  envelopes: readonly {
    readonly memberKeyFingerprint: string;
    readonly userId: string;
  }[],
) {
  return envelopes
    .map(({ memberKeyFingerprint, userId }) => ({
      memberKeyFingerprint,
      userId,
    }))
    .sort((left, right) => (left.userId < right.userId ? -1 : 1));
}

// Each case replaces the wraps of its own fresh state: wraps already stored
// for a state are returned without a recipient read.
test("member recipients come from the identity rows a transaction holds", async () => {
  // Every member's identity row is held: no read of `users` at all.
  const fixture = await groupFixture();
  const allHeld = await replaceHolding(fixture, fixture.userIds);
  expect(allHeld.usersSelects).toEqual([]);
  expect(membersOf(allHeld.stored)).toEqual(membersOf(fixture.input.envelopes));
});

test("member recipients not held are read by their recipient columns alone", async () => {
  // One is held: the other alone is read, without its signing key.
  const fixture = await groupFixture();
  const [held, unread] = fixture.userIds;
  if (!held || !unread) throw new Error("Missing member fixtures");
  const mixed = await replaceHolding(fixture, [held]);
  expect(mixed.usersSelects).toEqual([
    { columns: recipientColumns, params: [unread] },
  ]);
  expect(membersOf(mixed.stored)).toEqual(membersOf(fixture.input.envelopes));

  // None is held: one read of both, as on the root executor.
  const other = await groupFixture();
  const noneHeld = await replaceHolding(other, []);
  expect(noneHeld.usersSelects.map(({ columns }) => columns)).toEqual([
    recipientColumns,
  ]);
  expect([...(noneHeld.usersSelects[0]?.params ?? [])].sort()).toEqual(
    [...other.userIds].sort(),
  );
  expect(membersOf(noneHeld.stored)).toEqual(membersOf(other.input.envelopes));
});
