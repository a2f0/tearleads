import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle as postgresDrizzle } from "drizzle-orm/pglite";
import { migrate as migratePostgres } from "drizzle-orm/pglite/migrator";
import {
  transparencyLogEntries,
  transparencyLogObjectTips,
  transparencyLogPendingLeaves,
  transparencyLogs,
  transparencyLogTiles,
  userRootIdentityPops,
  users,
} from "./schema";

const LOG_ID = "transparency.tearleads.com/v1/local";
const ORG_ID = "20000000-0000-4000-8000-000000000001";
const USER_ID = "20000000-0000-4000-8000-000000000002";
const OTHER_USER_ID = "20000000-0000-4000-8000-000000000003";
const EMPTY_ROOT =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const HEX_A = "a".repeat(64);
const HEX_B = "b".repeat(64);
const HEX_C = "c".repeat(64);
const HEX_D = "d".repeat(64);
const WITNESSED_AT = new Date("2026-12-28T20:01:00.000Z");

const SAMPLE_CHECKPOINT = {
  c2spNoteSignature: null,
  issuedAt: "2026-12-28T20:00:00.000Z",
  logId: LOG_ID,
  logKeyFingerprint: HEX_A,
  logRoot: HEX_B,
  mapRoot: null,
  signature: "c2ln",
  treeSize: 1,
  version: 1 as const,
  witnessCosignatures: [],
};

async function expectConstraintFailure(
  operation: Promise<unknown>,
  constraintName: string,
): Promise<void> {
  try {
    await operation;
  } catch (error: unknown) {
    const cause = error instanceof Error ? error.cause : undefined;
    expect(`${String(error)} ${String(cause)}`).toContain(constraintName);
    return;
  }
  throw new Error(`Expected constraint failure ${constraintName}`);
}

async function openMigratedDb() {
  const client = new PGlite();
  const db = postgresDrizzle(client);
  await migratePostgres(db, {
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  });
  await db.insert(transparencyLogs).values({
    genesisLogRoot: EMPTY_ROOT,
    genesisTreeSize: 0,
    logId: LOG_ID,
    logKeyFingerprint: HEX_A,
    sequencedLogRoot: EMPTY_ROOT,
    sequencedTreeSize: 0,
  });
  return { client, db };
}

function makeEntry(
  overrides: Partial<typeof transparencyLogEntries.$inferInsert> = {},
): typeof transparencyLogEntries.$inferInsert {
  return {
    canonicalLeafJson: '{"version":1}',
    isTerminal: false,
    leafHash: HEX_C,
    leafIndex: 1,
    leafKind: "access_manifest_head",
    lineageHash: HEX_D,
    logId: LOG_ID,
    objectKey: `manifest:document:${ORG_ID}:doc-1`,
    organizationId: ORG_ID,
    prevHash: null,
    ...overrides,
  };
}

function makeTip(
  overrides: Partial<typeof transparencyLogObjectTips.$inferInsert> = {},
): typeof transparencyLogObjectTips.$inferInsert {
  return {
    isTerminal: true,
    latestLeafIndex: 0,
    latestLeafKind: "root_identity_pop",
    latestLineageHash: HEX_C,
    logId: LOG_ID,
    objectKey: `user:${USER_ID}`,
    tipState: {
      commitmentHash: HEX_C,
      kind: "terminal",
      leafKind: "root_identity_pop",
    },
    ...overrides,
  };
}

function makeRootPop(
  overrides: Partial<typeof userRootIdentityPops.$inferInsert> = {},
): typeof userRootIdentityPops.$inferInsert {
  return {
    identityBundleFingerprint: HEX_C,
    identityTrustDomain: "https://api.tearleads.com",
    rootRecoveryKeyFingerprint: HEX_B,
    rootSigningKeyFingerprint: HEX_A,
    signature: "c2ln",
    signedAt: "2026-12-28T20:00:00.000Z",
    statementHash: HEX_D,
    suite: "ml-dsa87-root-identity-pop-v1",
    userId: USER_ID,
    version: 1,
    ...overrides,
  };
}

test("transparency_logs, tips, and tiles enforce monotonic sizes, hashes, and tile geometry", async () => {
  const { client, db } = await openMigratedDb();
  try {
    const invalidLogUpdates: readonly [
      Partial<typeof transparencyLogs.$inferInsert>,
      string,
    ][] = [
      [
        { signedCheckpoint: SAMPLE_CHECKPOINT, signedTreeSize: 1 },
        "transparency_logs_signed_size_order",
      ],
      [
        { sequencedTreeSize: 2, signedTreeSize: 1 },
        "transparency_logs_signed_checkpoint_check",
      ],
      [
        { witnessedAt: WITNESSED_AT, witnessedCheckpoint: SAMPLE_CHECKPOINT },
        "transparency_logs_witnessed_checkpoint_check",
      ],
      [
        {
          sequencedTreeSize: 2,
          signedCheckpoint: SAMPLE_CHECKPOINT,
          signedTreeSize: 1,
          witnessedCheckpoint: SAMPLE_CHECKPOINT,
          witnessedTreeSize: 1,
        },
        "transparency_logs_witnessed_checkpoint_check",
      ],
      [
        { witnessedAt: WITNESSED_AT },
        "transparency_logs_witnessed_checkpoint_check",
      ],
      [{ status: "unknown" as "active" }, "transparency_logs_status_check"],
      [
        { sequencedLogRoot: "A".repeat(64) },
        "transparency_logs_sequenced_root_hex",
      ],
    ];
    for (const [patch, constraint] of invalidLogUpdates) {
      await expectConstraintFailure(
        db
          .update(transparencyLogs)
          .set(patch)
          .where(eq(transparencyLogs.logId, LOG_ID)),
        constraint,
      );
    }

    await db
      .update(transparencyLogs)
      .set({
        sequencedLogRoot: HEX_B,
        sequencedTreeSize: 2,
        signedCheckpoint: SAMPLE_CHECKPOINT,
        signedTreeSize: 1,
        witnessedAt: WITNESSED_AT,
        witnessedCheckpoint: SAMPLE_CHECKPOINT,
        witnessedTreeSize: 1,
      })
      .where(eq(transparencyLogs.logId, LOG_ID));

    await db.insert(transparencyLogObjectTips).values(makeTip());
    const invalidTips: readonly [
      Partial<typeof transparencyLogObjectTips.$inferInsert>,
      string,
    ][] = [
      [
        {
          isTerminal: false,
          latestLeafIndex: 1,
          latestLeafKind: "purge_proof",
          latestLineageHash: HEX_D,
          objectKey: `manifest:document:${ORG_ID}:doc-1`,
          tipState: {
            commitmentHash: HEX_D,
            counter: 1,
            kind: "counter",
            leafKind: "access_manifest_head",
          },
        },
        "transparency_log_object_tips_terminal_check",
      ],
      [
        {
          latestLeafIndex: 1,
          latestLeafKind: "purge_proof",
          latestLineageHash: HEX_D,
          objectKey: `manifest:document:${ORG_ID}:doc-bad-hash`,
          tipState: {
            commitmentHash: HEX_A,
            kind: "terminal",
            leafKind: "purge_proof",
          },
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          isTerminal: false,
          latestLeafIndex: 1,
          latestLeafKind: "access_manifest_head",
          latestLineageHash: HEX_D,
          objectKey: `manifest:document:${ORG_ID}:doc-bad-kind`,
          tipState: {
            commitmentHash: HEX_D,
            kind: "terminal",
            leafKind: "purge_proof",
          },
        },
        "transparency_log_object_tips_state_object",
      ],
    ];
    for (const [override, constraint] of invalidTips) {
      await expectConstraintFailure(
        db.insert(transparencyLogObjectTips).values(makeTip(override)),
        constraint,
      );
    }

    await db.insert(transparencyLogTiles).values({
      hashesHex: `${HEX_A}${HEX_B}`,
      logId: LOG_ID,
      tileIndex: 0,
      tileLevel: 0,
      tileWidth: 2,
    });
    for (const [tile, constraint] of [
      [
        {
          hashesHex: HEX_A,
          logId: LOG_ID,
          tileIndex: 0,
          tileLevel: 8,
          tileWidth: 1,
        },
        "transparency_log_tiles_level_range",
      ],
      [
        {
          hashesHex: HEX_A,
          logId: LOG_ID,
          tileIndex: 1,
          tileLevel: 0,
          tileWidth: 2,
        },
        "transparency_log_tiles_hashes_hex_check",
      ],
    ] as const) {
      await expectConstraintFailure(
        db.insert(transparencyLogTiles).values(tile),
        constraint,
      );
    }

    await expectConstraintFailure(
      db.delete(transparencyLogs).where(eq(transparencyLogs.logId, LOG_ID)),
      "transparency_log_",
    );
  } finally {
    await client.close();
  }
});

test("pending leaves, dense log entries, and user_root_identity_pops enforce scope, status, and cascade rules", async () => {
  const { client, db } = await openMigratedDb();
  try {
    const [p1, p2] = await db
      .insert(transparencyLogPendingLeaves)
      .values([
        {
          canonicalLeafJson: '{"version":1}',
          leafHash: HEX_A,
          leafKind: "root_identity_pop",
          logId: LOG_ID,
          objectKey: `user:${USER_ID}`,
          userId: USER_ID,
        },
        {
          canonicalLeafJson: '{"version":1}',
          leafHash: HEX_B,
          leafKind: "access_manifest_head",
          logId: LOG_ID,
          objectKey: `manifest:document:${ORG_ID}:doc-1`,
          organizationId: ORG_ID,
        },
      ])
      .returning();
    expect(p1?.pendingSeq).toBe(1);
    expect(p2?.pendingSeq).toBe(2);

    // Scope checks reject carrying both userId and organizationId in either direction.
    for (const badPending of [
      {
        canonicalLeafJson: '{"version":1}',
        leafHash: HEX_C,
        leafKind: "root_identity_pop" as const,
        logId: LOG_ID,
        objectKey: `user:${USER_ID}`,
        organizationId: ORG_ID,
        userId: USER_ID,
      },
      {
        canonicalLeafJson: '{"version":1}',
        leafHash: HEX_C,
        leafKind: "access_manifest_head" as const,
        logId: LOG_ID,
        objectKey: `manifest:document:${ORG_ID}:doc-bad`,
        organizationId: ORG_ID,
        userId: USER_ID,
      },
    ]) {
      await expectConstraintFailure(
        db.insert(transparencyLogPendingLeaves).values(badPending),
        "transparency_log_pending_leaves_scope_check",
      );
    }

    // Sequenced rows require sequencedLeafIndex + processedAt and unique leafIndex per log.
    await expectConstraintFailure(
      db
        .update(transparencyLogPendingLeaves)
        .set({ processedAt: WITNESSED_AT, status: "sequenced" })
        .where(eq(transparencyLogPendingLeaves.pendingSeq, 1)),
      "transparency_log_pending_leaves_status_check",
    );
    await db
      .update(transparencyLogPendingLeaves)
      .set({
        processedAt: WITNESSED_AT,
        sequencedLeafIndex: 0,
        status: "sequenced",
      })
      .where(eq(transparencyLogPendingLeaves.pendingSeq, 1));
    await expectConstraintFailure(
      db
        .update(transparencyLogPendingLeaves)
        .set({
          processedAt: WITNESSED_AT,
          sequencedLeafIndex: 0,
          status: "sequenced",
        })
        .where(eq(transparencyLogPendingLeaves.pendingSeq, 2)),
      "transparency_log_pending_leaves_sequenced_leaf_idx",
    );

    // Quarantined rows require a non-empty reason + processedAt and no leafIndex.
    await expectConstraintFailure(
      db
        .update(transparencyLogPendingLeaves)
        .set({ processedAt: WITNESSED_AT, status: "quarantined" })
        .where(eq(transparencyLogPendingLeaves.pendingSeq, 2)),
      "transparency_log_pending_leaves_status_check",
    );
    await db
      .update(transparencyLogPendingLeaves)
      .set({
        processedAt: WITNESSED_AT,
        quarantineReason: "stale_predecessor",
        status: "quarantined",
      })
      .where(eq(transparencyLogPendingLeaves.pendingSeq, 2));

    // Dense entries enforce unique leafHash, scope, and kind-specific prevHash rules.
    await db.insert(transparencyLogEntries).values(
      makeEntry({
        isTerminal: true,
        leafHash: HEX_A,
        leafIndex: 0,
        leafKind: "root_identity_pop",
        lineageHash: HEX_C,
        objectKey: `user:${USER_ID}`,
        organizationId: null,
        userId: USER_ID,
      }),
    );
    for (const [override, constraint] of [
      [{ leafHash: HEX_A }, "transparency_log_entries_leaf_hash_idx"],
      [{ userId: USER_ID }, "transparency_log_entries_scope_check"],
      [
        { isTerminal: true, leafHash: HEX_B, leafKind: "purge_proof" as const },
        "transparency_log_entries_prev_hash_kind_check",
      ],
    ] as const) {
      await expectConstraintFailure(
        db.insert(transparencyLogEntries).values(makeEntry(override)),
        constraint,
      );
    }

    // user_root_identity_pops enforces suite, timestamp format, statementHash uniqueness, and cascade delete.
    await db.insert(users).values([
      {
        defaultOrganizationId: ORG_ID,
        encapsulationKeyFingerprint: HEX_B,
        encapsulationPublicKey: "a2Vt",
        fingerprint: HEX_A,
        id: USER_ID,
        signingPublicKey: "c2lnbg==",
      },
      {
        defaultOrganizationId: ORG_ID,
        encapsulationKeyFingerprint: HEX_D,
        encapsulationPublicKey: "a2VtMg==",
        fingerprint: HEX_C,
        id: OTHER_USER_ID,
        signingPublicKey: "c2lnbjI=",
      },
    ]);
    await db.insert(userRootIdentityPops).values(makeRootPop());
    for (const [override, constraint] of [
      [
        {
          rootRecoveryKeyFingerprint: HEX_D,
          rootSigningKeyFingerprint: HEX_C,
          signature: "c2lnMg==",
          userId: OTHER_USER_ID,
        },
        "user_root_identity_pops_statement_hash_idx",
      ],
      [
        {
          rootRecoveryKeyFingerprint: HEX_D,
          rootSigningKeyFingerprint: HEX_C,
          signature: "c2lnMg==",
          statementHash: "f".repeat(64),
          suite: "unknown-suite",
          userId: OTHER_USER_ID,
        },
        "user_root_identity_pops_suite_check",
      ],
      [
        {
          rootRecoveryKeyFingerprint: HEX_D,
          rootSigningKeyFingerprint: HEX_C,
          signature: "c2lnMg==",
          signedAt: "2026-12-28T20:00:00Z",
          statementHash: "e".repeat(64),
          userId: OTHER_USER_ID,
        },
        "user_root_identity_pops_signed_at_format",
      ],
    ] as const) {
      await expectConstraintFailure(
        db.insert(userRootIdentityPops).values(makeRootPop(override)),
        constraint,
      );
    }

    await db.delete(users).where(eq(users.id, USER_ID));
    const remaining = await db
      .select()
      .from(userRootIdentityPops)
      .where(eq(userRootIdentityPops.userId, USER_ID));
    expect(remaining).toHaveLength(0);
  } finally {
    await client.close();
  }
});
