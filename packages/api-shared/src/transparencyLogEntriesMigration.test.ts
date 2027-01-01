import { expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  expectConstraintFailure,
  openMigratedTransparencyDb,
  TEST_HEX_A,
  TEST_HEX_B,
  TEST_HEX_C,
  TEST_HEX_D,
  TEST_LOG_ID,
  TEST_ORG_ID,
  TEST_OTHER_USER_ID,
  TEST_USER_ID,
  TEST_WITNESSED_AT,
} from "./migration.testFixtures";
import {
  transparencyLogEntries,
  transparencyLogPendingLeaves,
  userRootIdentityPops,
  users,
} from "./schema";

function makeEntry(
  overrides: Partial<typeof transparencyLogEntries.$inferInsert> = {},
): typeof transparencyLogEntries.$inferInsert {
  return {
    canonicalLeafJson: '{"version":1}',
    isTerminal: false,
    leafHash: TEST_HEX_C,
    leafIndex: 1,
    leafKind: "access_manifest_head",
    lineageHash: TEST_HEX_D,
    logId: TEST_LOG_ID,
    objectKey: `manifest:document:${TEST_ORG_ID}:doc-1`,
    organizationId: TEST_ORG_ID,
    prevHash: null,
    ...overrides,
  };
}

function makeRootPop(
  overrides: Partial<typeof userRootIdentityPops.$inferInsert> = {},
): typeof userRootIdentityPops.$inferInsert {
  return {
    identityBundleFingerprint: TEST_HEX_C,
    identityTrustDomain: "https://api.tearleads.com",
    rootRecoveryKeyFingerprint: TEST_HEX_B,
    rootSigningKeyFingerprint: TEST_HEX_A,
    signature: "c2ln",
    signedAt: "2026-12-28T20:00:00.000Z",
    statementHash: TEST_HEX_D,
    suite: "ml-dsa87-root-identity-pop-v1",
    userId: TEST_USER_ID,
    version: 1,
    ...overrides,
  };
}

test("pending leaves, dense log entries, and user_root_identity_pops enforce scope, status, and cascade rules", async () => {
  const { client, db } = await openMigratedTransparencyDb();
  try {
    const [p1, p2] = await db
      .insert(transparencyLogPendingLeaves)
      .values([
        {
          canonicalLeafJson: '{"version":1}',
          leafHash: TEST_HEX_A,
          leafKind: "root_identity_pop",
          logId: TEST_LOG_ID,
          objectKey: `user:${TEST_USER_ID}`,
          userId: TEST_USER_ID,
        },
        {
          canonicalLeafJson: '{"version":1}',
          leafHash: TEST_HEX_B,
          leafKind: "access_manifest_head",
          logId: TEST_LOG_ID,
          objectKey: `manifest:document:${TEST_ORG_ID}:doc-1`,
          organizationId: TEST_ORG_ID,
        },
      ])
      .returning();
    expect(p1?.pendingSeq).toBe(1);
    expect(p2?.pendingSeq).toBe(2);

    for (const badPending of [
      {
        canonicalLeafJson: '{"version":1}',
        leafHash: TEST_HEX_C,
        leafKind: "root_identity_pop" as const,
        logId: TEST_LOG_ID,
        objectKey: `user:${TEST_USER_ID}`,
        organizationId: TEST_ORG_ID,
        userId: TEST_USER_ID,
      },
      {
        canonicalLeafJson: '{"version":1}',
        leafHash: TEST_HEX_C,
        leafKind: "access_manifest_head" as const,
        logId: TEST_LOG_ID,
        objectKey: `manifest:document:${TEST_ORG_ID}:doc-bad`,
        organizationId: TEST_ORG_ID,
        userId: TEST_USER_ID,
      },
    ]) {
      await expectConstraintFailure(
        db.insert(transparencyLogPendingLeaves).values(badPending),
        "transparency_log_pending_leaves_scope_check",
      );
    }

    const updatePending = (
      pendingSeq: number,
      patch: Partial<typeof transparencyLogPendingLeaves.$inferInsert>,
    ) =>
      db
        .update(transparencyLogPendingLeaves)
        .set({ processedAt: TEST_WITNESSED_AT, ...patch })
        .where(eq(transparencyLogPendingLeaves.pendingSeq, pendingSeq));

    await expectConstraintFailure(
      updatePending(1, { status: "sequenced" }),
      "transparency_log_pending_leaves_status_check",
    );
    await updatePending(1, { sequencedLeafIndex: 0, status: "sequenced" });
    await expectConstraintFailure(
      updatePending(2, { sequencedLeafIndex: 0, status: "sequenced" }),
      "transparency_log_pending_leaves_sequenced_leaf_idx",
    );

    await expectConstraintFailure(
      updatePending(2, { status: "quarantined" }),
      "transparency_log_pending_leaves_status_check",
    );
    await updatePending(2, {
      quarantineReason: "stale_predecessor",
      status: "quarantined",
    });

    await db.insert(transparencyLogEntries).values(
      makeEntry({
        isTerminal: true,
        leafHash: TEST_HEX_A,
        leafIndex: 0,
        leafKind: "root_identity_pop",
        lineageHash: TEST_HEX_C,
        objectKey: `user:${TEST_USER_ID}`,
        organizationId: null,
        userId: TEST_USER_ID,
      }),
    );
    for (const [override, constraint] of [
      [{ leafHash: TEST_HEX_A }, "transparency_log_entries_leaf_hash_idx"],
      [{ userId: TEST_USER_ID }, "transparency_log_entries_scope_check"],
      [
        {
          isTerminal: true,
          leafHash: TEST_HEX_B,
          leafKind: "purge_proof" as const,
        },
        "transparency_log_entries_prev_hash_kind_check",
      ],
    ] as const) {
      await expectConstraintFailure(
        db.insert(transparencyLogEntries).values(makeEntry(override)),
        constraint,
      );
    }

    await db.insert(users).values([
      {
        defaultOrganizationId: TEST_ORG_ID,
        encapsulationKeyFingerprint: TEST_HEX_B,
        encapsulationPublicKey: "a2Vt",
        fingerprint: TEST_HEX_A,
        id: TEST_USER_ID,
        signingPublicKey: "c2lnbg==",
      },
      {
        defaultOrganizationId: TEST_ORG_ID,
        encapsulationKeyFingerprint: TEST_HEX_D,
        encapsulationPublicKey: "a2VtMg==",
        fingerprint: TEST_HEX_C,
        id: TEST_OTHER_USER_ID,
        signingPublicKey: "c2lnbjI=",
      },
    ]);
    await db.insert(userRootIdentityPops).values(makeRootPop());
    const otherUserPop = {
      rootRecoveryKeyFingerprint: TEST_HEX_D,
      rootSigningKeyFingerprint: TEST_HEX_C,
      signature: "c2lnMg==",
      userId: TEST_OTHER_USER_ID,
    };
    for (const [override, constraint] of [
      [otherUserPop, "user_root_identity_pops_statement_hash_idx"],
      [
        {
          ...otherUserPop,
          statementHash: "f".repeat(64),
          suite: "unknown-suite",
        },
        "user_root_identity_pops_suite_check",
      ],
      [
        {
          ...otherUserPop,
          signedAt: "2026-12-28T20:00:00Z",
          statementHash: "e".repeat(64),
        },
        "user_root_identity_pops_signed_at_format",
      ],
    ] as const) {
      await expectConstraintFailure(
        db.insert(userRootIdentityPops).values(makeRootPop(override)),
        constraint,
      );
    }

    await db.delete(users).where(eq(users.id, TEST_USER_ID));
    const remaining = await db
      .select()
      .from(userRootIdentityPops)
      .where(eq(userRootIdentityPops.userId, TEST_USER_ID));
    expect(remaining).toHaveLength(0);
  } finally {
    await client.close();
  }
});
