import { test } from "bun:test";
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
  transparencyLogObjectTips,
  transparencyLogs,
  transparencyLogTiles,
} from "./schema";

const SAMPLE_CHECKPOINT = {
  c2spNoteSignature: null,
  issuedAt: "2026-12-28T20:00:00.000Z",
  logId: TEST_LOG_ID,
  logKeyFingerprint: TEST_HEX_A,
  logRoot: TEST_HEX_B,
  mapRoot: null,
  signature: "c2ln",
  treeSize: 1,
  version: 1 as const,
  witnessCosignatures: [],
};

function makeTip(
  overrides: Partial<typeof transparencyLogObjectTips.$inferInsert> = {},
): typeof transparencyLogObjectTips.$inferInsert {
  return {
    isTerminal: true,
    latestLeafIndex: 0,
    latestLeafKind: "root_identity_pop",
    latestLineageHash: TEST_HEX_C,
    logId: TEST_LOG_ID,
    objectKey: `user:${TEST_USER_ID}`,
    tipState: {
      commitmentHash: TEST_HEX_C,
      kind: "terminal",
      leafKind: "root_identity_pop",
    },
    ...overrides,
  };
}

test("transparency_logs, tips, and tiles enforce NULL-safe JSONB checks, sizes, and tile geometry", async () => {
  const { client, db } = await openMigratedTransparencyDb();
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
        {
          sequencedTreeSize: 2,
          signedCheckpoint: {} as never,
          signedTreeSize: 1,
        },
        "transparency_logs_signed_checkpoint_check",
      ],
      [
        {
          sequencedTreeSize: 2,
          signedCheckpoint: { ...SAMPLE_CHECKPOINT, treeSize: 2 },
          signedTreeSize: 1,
        },
        "transparency_logs_signed_checkpoint_check",
      ],
      [
        {
          witnessedAt: TEST_WITNESSED_AT,
          witnessedCheckpoint: SAMPLE_CHECKPOINT,
        },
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
        { witnessedAt: TEST_WITNESSED_AT },
        "transparency_logs_witnessed_checkpoint_check",
      ],
      [
        {
          sequencedTreeSize: 2,
          signedCheckpoint: SAMPLE_CHECKPOINT,
          signedTreeSize: 1,
          witnessedAt: TEST_WITNESSED_AT,
          witnessedCheckpoint: { ...SAMPLE_CHECKPOINT, treeSize: 0 },
          witnessedTreeSize: 1,
        },
        "transparency_logs_witnessed_checkpoint_check",
      ],
      [
        {
          sequencedTreeSize: 2,
          signedCheckpoint: { ...SAMPLE_CHECKPOINT, logId: "other-log" },
          signedTreeSize: 1,
        },
        "transparency_logs_signed_checkpoint_check",
      ],
      [
        {
          sequencedTreeSize: 2,
          signedCheckpoint: SAMPLE_CHECKPOINT,
          signedTreeSize: 1,
          witnessedAt: TEST_WITNESSED_AT,
          witnessedCheckpoint: { ...SAMPLE_CHECKPOINT, logId: "other-log" },
          witnessedTreeSize: 1,
        },
        "transparency_logs_witnessed_checkpoint_check",
      ],
      [
        {
          genesisTreeSize: 5,
          sourceCheckpoint: {
            breakGlassDr: false,
            sourceLogId: TEST_LOG_ID,
            sourceLogRoot: TEST_HEX_A,
            sourceTreeSize: 5,
          },
        },
        "transparency_logs_genesis_size_range",
      ],
      [
        {
          genesisTreeSize: 5,
          sequencedTreeSize: 5,
          sourceCheckpoint: {} as never,
        },
        "transparency_logs_source_checkpoint_check",
      ],
      [
        { genesisTreeSize: 5, sequencedTreeSize: 5 },
        "transparency_logs_source_checkpoint_check",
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
          .where(eq(transparencyLogs.logId, TEST_LOG_ID)),
        constraint,
      );
    }

    await db.insert(transparencyLogs).values({
      genesisLogRoot: TEST_HEX_A,
      genesisTreeSize: 5,
      logId: `${TEST_LOG_ID}/shards/draft-1`,
      logKeyFingerprint: TEST_HEX_A,
      sequencedLogRoot: TEST_HEX_A,
      sequencedTreeSize: 5,
      sourceCheckpoint: {
        breakGlassDr: false,
        sourceLogId: TEST_LOG_ID,
        sourceLogRoot: TEST_HEX_A,
        sourceTreeSize: 5,
      },
      status: "draft",
    });

    await db
      .update(transparencyLogs)
      .set({
        sequencedLogRoot: TEST_HEX_B,
        sequencedTreeSize: 2,
        signedCheckpoint: SAMPLE_CHECKPOINT,
        signedTreeSize: 1,
        witnessedAt: TEST_WITNESSED_AT,
        witnessedCheckpoint: SAMPLE_CHECKPOINT,
        witnessedTreeSize: 1,
      })
      .where(eq(transparencyLogs.logId, TEST_LOG_ID));

    await db.insert(transparencyLogObjectTips).values([
      makeTip(),
      makeTip({
        isTerminal: false,
        latestLeafIndex: 1,
        latestLeafKind: "attachment_binding_event",
        latestLineageHash: TEST_HEX_D,
        objectKey: `attachment-slot:${TEST_ORG_ID}:doc-1:${TEST_HEX_A}`,
        tipState: {
          commitmentHash: TEST_HEX_D,
          kind: "slot",
          seenBindingIds: ["bind-1"],
          state: { bindingId: "bind-1", blobId: "blob-1", status: "bound" },
        },
      }),
    ]);

    const invalidTips: readonly [
      Partial<typeof transparencyLogObjectTips.$inferInsert>,
      string,
    ][] = [
      [
        {
          isTerminal: false,
          latestLeafIndex: 2,
          latestLeafKind: "purge_proof",
          latestLineageHash: TEST_HEX_D,
          objectKey: `manifest:document:${TEST_ORG_ID}:doc-1`,
          tipState: {
            commitmentHash: TEST_HEX_D,
            counter: 1,
            kind: "counter",
            leafKind: "purge_proof" as "access_manifest_head",
          },
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          objectKey: `user:${TEST_OTHER_USER_ID}-empty`,
          tipState: {} as never,
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          objectKey: `user:${TEST_OTHER_USER_ID}-no-hash`,
          tipState: {
            kind: "terminal",
            leafKind: "root_identity_pop",
          } as never,
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          objectKey: `user:${TEST_OTHER_USER_ID}-no-kind`,
          tipState: {
            commitmentHash: TEST_HEX_C,
            leafKind: "root_identity_pop",
          } as never,
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          isTerminal: false,
          latestLeafIndex: 2,
          latestLeafKind: "access_manifest_head",
          latestLineageHash: TEST_HEX_D,
          objectKey: `manifest:document:${TEST_ORG_ID}:doc-slot`,
          tipState: {
            commitmentHash: TEST_HEX_D,
            kind: "slot",
            seenBindingIds: [],
            state: { detachedBindingId: "b1", status: "detached" },
          },
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          latestLeafIndex: 2,
          latestLeafKind: "purge_proof",
          latestLineageHash: TEST_HEX_D,
          objectKey: `manifest:document:${TEST_ORG_ID}:doc-bad-hash`,
          tipState: {
            commitmentHash: TEST_HEX_A,
            kind: "terminal",
            leafKind: "purge_proof",
          },
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          isTerminal: false,
          latestLeafIndex: 2,
          latestLeafKind: "user_device_state_head",
          latestLineageHash: TEST_HEX_D,
          objectKey: `device-chain:${TEST_USER_ID}-bad-counter`,
          tipState: {
            commitmentHash: TEST_HEX_D,
            counter: 1,
            kind: "counter",
            leafKind: "user_device_state_head" as "access_manifest_head",
          },
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          isTerminal: false,
          latestLeafIndex: 2,
          latestLeafKind: "attachment_binding_event",
          latestLineageHash: TEST_HEX_D,
          objectKey: `attachment-slot:${TEST_ORG_ID}:doc-1:${TEST_HEX_B}`,
          tipState: {
            commitmentHash: TEST_HEX_D,
            counter: 1,
            kind: "counter",
            leafKind: "attachment_binding_event" as "access_manifest_head",
          },
        },
        "transparency_log_object_tips_state_object",
      ],
      [
        {
          isTerminal: false,
          latestLeafIndex: 2,
          latestLeafKind: "access_manifest_head",
          latestLineageHash: TEST_HEX_D,
          objectKey: `manifest:document:${TEST_ORG_ID}:doc-bad-kind`,
          tipState: {
            commitmentHash: TEST_HEX_D,
            kind: "terminal",
            leafKind: "access_manifest_head" as "purge_proof",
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
      hashesHex: `${TEST_HEX_A}${TEST_HEX_B}`,
      logId: TEST_LOG_ID,
      tileIndex: 0,
      tileLevel: 0,
      tileWidth: 2,
    });
    for (const [tile, constraint] of [
      [
        {
          hashesHex: TEST_HEX_A,
          logId: TEST_LOG_ID,
          tileIndex: 0,
          tileLevel: 8,
          tileWidth: 1,
        },
        "transparency_log_tiles_level_range",
      ],
      [
        {
          hashesHex: TEST_HEX_A,
          logId: TEST_LOG_ID,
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
      db
        .delete(transparencyLogs)
        .where(eq(transparencyLogs.logId, TEST_LOG_ID)),
      "transparency_log_",
    );
  } finally {
    await client.close();
  }
});
