import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  principalHistoryProgress,
  principalMemberEnvelopes,
  principalStatePayloads,
  principalStates,
} from "@tearleads/api-shared/schema";
import { and, eq } from "drizzle-orm";
import { readPrincipalHistoryEntryRows } from "./principalHistoryEntry";
import {
  clearPrincipalHistoryProgressCache,
  discardPrincipalHistoryProgress,
  selectPrincipalHistoryProgress,
  upsertPrincipalHistoryProgress,
} from "./principalHistoryProgressStore";
import {
  getPrincipalPolicyArtifactsForState,
  type PrincipalPolicyArtifactRead,
} from "./principalPolicyArtifacts";
import { clearPrincipalPolicyArtifactsCache } from "./principalPolicyArtifactsCache";

const signedAt = new Date("2026-11-30T12:00:00.000Z");

async function insertPrincipalState(principalId: string, stateHash: string) {
  await db.insert(principalStates).values({
    principalType: "group",
    principalId,
    version: 1,
    prevStateHash: null,
    keyEpoch: 1,
    encapsulationPublicKey: "encap-key",
    keyFingerprint: "key-fp",
    membershipMode: "projection",
    membershipRoot: "membership-root",
    memberEnvelopesRoot: "envelopes-root",
    projectionRoot: "projection-root",
    grantRoot: "grant-root",
    payloadCiphertextHash: "payload-hash",
    memberCount: 2,
    grantCount: 0,
    containerGrants: [],
    externalAuthority: null,
    stateHash,
    signedAt,
    signerDeviceId: "root",
    signerUserId: crypto.randomUUID(),
    signerUserKeyFingerprint: "signer-fp",
    signature: "signature",
  });
}

test("cached policy artifacts elide SQL bytes and detect deletions or delimiter-injection tamper", async () => {
  clearPrincipalPolicyArtifactsCache();
  const principalId = crypto.randomUUID();
  const stateHash = `artifacts-probe-${crypto.randomUUID()}`;
  const [userA, userB, userC, userD] = [
    "00000000-0000-4000-8000-000000000001",
    "09ffffff-ffff-4fff-8fff-ffffffffffff",
    "0a000000-0000-4000-8000-000000000000",
    "ffffffff-ffff-4fff-8fff-ffffffffffff",
  ];
  if (!userA || !userB || !userC || !userD)
    throw new Error("Expected hex-boundary UUIDs");

  await insertPrincipalState(principalId, stateHash);
  await db.insert(principalStatePayloads).values({
    principalType: "group",
    principalId,
    stateHash,
    ciphertext: "payload-ciphertext-v1",
  });
  await db.insert(principalMemberEnvelopes).values([
    {
      principalType: "group",
      principalId,
      stateHash,
      epoch: 1,
      userId: userC,
      userDeviceStateHash: "state-c",
      userKeyEpoch: 1,
      memberKeyFingerprint: "fp-c",
      kemCipherText: "kem-c",
      wrappedKey: "wrap-c",
    },
    {
      principalType: "group",
      principalId,
      stateHash,
      epoch: 1,
      userId: userA,
      userDeviceStateHash: "state-a",
      userKeyEpoch: 1,
      memberKeyFingerprint: "fp-a",
      kemCipherText: "kem-a",
      wrappedKey: "wrap-a",
    },
    {
      principalType: "group",
      principalId,
      stateHash,
      epoch: 1,
      userId: userD,
      userDeviceStateHash: "state-d",
      userKeyEpoch: 1,
      memberKeyFingerprint: "fp-d",
      kemCipherText: "kem-d",
      wrappedKey: "wrap-d",
    },
    {
      principalType: "group",
      principalId,
      stateHash,
      epoch: 1,
      userId: userB,
      userDeviceStateHash: "state-b",
      userKeyEpoch: 1,
      memberKeyFingerprint: "fp-b",
      kemCipherText: "kem-b",
      wrappedKey: "wrap-b",
    },
  ]);

  try {
    const cold = await getPrincipalPolicyArtifactsForState(
      "group",
      principalId,
      stateHash,
      db,
    );
    expect(cold.payload?.ciphertext).toBe("payload-ciphertext-v1");
    expect(cold.memberEnvelopes.map((e) => e.userId)).toEqual([
      userA,
      userB,
      userC,
      userD,
    ]);

    const warmCounter = { statements: 0 };
    const warm = await withDatabaseStatementCounter(warmCounter, () =>
      getPrincipalPolicyArtifactsForState("group", principalId, stateHash, db),
    );
    expect(warmCounter.statements).toBe(1);
    expect(warm).toEqual(cold);

    const warmEntryRead: PrincipalPolicyArtifactRead = { stateHash };
    const warmEntryCounter = { statements: 0 };
    await withDatabaseStatementCounter(warmEntryCounter, () =>
      readPrincipalHistoryEntryRows(
        db,
        { principalType: "group", principalId, version: 1 },
        warmEntryRead,
      ),
    );
    expect(warmEntryCounter.statements).toBe(1);
    expect(warmEntryRead.artifacts).toEqual(cold);

    // Payload-only rewrite while member envelopes still match: check query
    // returns updated ciphertext in 1 statement and re-caches it.
    await db
      .update(principalStatePayloads)
      .set({ ciphertext: "payload-ciphertext-v2" })
      .where(eq(principalStatePayloads.stateHash, stateHash));
    const rewriteCounter = { statements: 0 };
    const rewritten = await withDatabaseStatementCounter(rewriteCounter, () =>
      getPrincipalPolicyArtifactsForState("group", principalId, stateHash, db),
    );
    expect(rewriteCounter.statements).toBe(1);
    expect(rewritten.payload?.ciphertext).toBe("payload-ciphertext-v2");
    expect(rewritten.memberEnvelopes).toEqual(cold.memberEnvelopes);
    const afterRewrite = await getPrincipalPolicyArtifactsForState(
      "group",
      principalId,
      stateHash,
      db,
    );
    expect(afterRewrite).toEqual(rewritten);

    // Delimiter-injection tamper: collapse 4 rows into 1 row embedding ASCII RS/US
    // delimiters inside wrapped_key. Length-prefixed framing must reject the cache.
    await db
      .delete(principalMemberEnvelopes)
      .where(
        and(
          eq(principalMemberEnvelopes.principalId, principalId),
          eq(principalMemberEnvelopes.userId, userB),
        ),
      );
    await db
      .delete(principalMemberEnvelopes)
      .where(
        and(
          eq(principalMemberEnvelopes.principalId, principalId),
          eq(principalMemberEnvelopes.userId, userC),
        ),
      );
    await db
      .delete(principalMemberEnvelopes)
      .where(
        and(
          eq(principalMemberEnvelopes.principalId, principalId),
          eq(principalMemberEnvelopes.userId, userD),
        ),
      );
    const forgedWrappedKey = `wrap-a\x1e${userB}\x1ffp-b\x1fkem-b\x1fwrap-b`;
    await db
      .update(principalMemberEnvelopes)
      .set({ wrappedKey: forgedWrappedKey })
      .where(
        and(
          eq(principalMemberEnvelopes.principalId, principalId),
          eq(principalMemberEnvelopes.userId, userA),
        ),
      );

    const entryArtifactRead: PrincipalPolicyArtifactRead = { stateHash };
    const entryCounter = { statements: 0 };
    await withDatabaseStatementCounter(entryCounter, () =>
      readPrincipalHistoryEntryRows(
        db,
        { principalType: "group", principalId, version: 1 },
        entryArtifactRead,
      ),
    );
    expect(entryCounter.statements).toBe(2);
    expect(entryArtifactRead.artifacts?.memberEnvelopes).toEqual([
      {
        userId: userA,
        userDeviceStateHash: "state-a",
        userKeyEpoch: 1,
        memberKeyFingerprint: "fp-a",
        kemCipherText: "kem-a",
        wrappedKey: forgedWrappedKey,
      },
    ]);

    // Deleting the payload row after re-caching must surface payload: null immediately.
    await db
      .delete(principalStatePayloads)
      .where(eq(principalStatePayloads.stateHash, stateHash));
    const afterDelete = await getPrincipalPolicyArtifactsForState(
      "group",
      principalId,
      stateHash,
      db,
    );
    expect(afterDelete.payload).toBeNull();
  } finally {
    await db
      .delete(principalMemberEnvelopes)
      .where(eq(principalMemberEnvelopes.principalId, principalId));
    await db
      .delete(principalStatePayloads)
      .where(eq(principalStatePayloads.principalId, principalId));
    await db
      .delete(principalStates)
      .where(eq(principalStates.principalId, principalId));
  }
});

test("cached principal history progress elides ciphertext and heals on discard", async () => {
  clearPrincipalHistoryProgressCache();
  const scope = {
    principalType: "group" as const,
    principalId: crypto.randomUUID(),
    verificationKind: "policy" as const,
    inputHash: `input-${crypto.randomUUID()}`,
    protectionId: "protection-1",
  };
  try {
    await upsertPrincipalHistoryProgress(db, [
      {
        ...scope,
        version: 2,
        keyEpoch: 1,
        stateHash: "state-2",
        keyFingerprint: "fp-1",
        progress: "progress-v2",
      },
      {
        ...scope,
        version: 5,
        keyEpoch: 1,
        stateHash: "state-5",
        keyFingerprint: "fp-1",
        progress: "progress-v5",
      },
    ]);

    const hitCounter = { statements: 0 };
    const hit = await withDatabaseStatementCounter(hitCounter, () =>
      selectPrincipalHistoryProgress(db, { ...scope, throughVersion: 5 }),
    );
    expect(hitCounter.statements).toBe(1);
    expect(hit?.progress).toBe("progress-v5");
    if (!hit) throw new Error("Expected v5 progress row");

    // Bounded historical lookup must return v2 without clobbering cached v5.
    const historical = await selectPrincipalHistoryProgress(db, {
      ...scope,
      throughVersion: 3,
    });
    expect(historical?.progress).toBe("progress-v2");

    // Discarding v5 must fall back to v2 and heal the cache to v2.
    await discardPrincipalHistoryProgress(db, {
      id: hit.id,
      progress: "progress-v5",
    });
    const afterDiscard = await selectPrincipalHistoryProgress(db, {
      ...scope,
      throughVersion: 5,
    });
    expect(afterDiscard?.version).toBe(2);
    expect(afterDiscard?.progress).toBe("progress-v2");
  } finally {
    await db
      .delete(principalHistoryProgress)
      .where(eq(principalHistoryProgress.principalId, scope.principalId));
  }
});
