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

const SIGNED_LOG_PATCH = {
  sequencedTreeSize: 2,
  signedCheckpoint: SAMPLE_CHECKPOINT,
  signedTreeSize: 1,
};

const WITNESSED_LOG_PATCH = {
  ...SIGNED_LOG_PATCH,
  witnessedAt: TEST_WITNESSED_AT,
  witnessedTreeSize: 1,
};

type TipInsert = typeof transparencyLogObjectTips.$inferInsert;

function makeTip(overrides: Partial<TipInsert> = {}): TipInsert {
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

function nonTerminalTip(
  latestLeafKind: TipInsert["latestLeafKind"],
  objectKey: string,
  tipState: TipInsert["tipState"],
): Partial<TipInsert> {
  return {
    isTerminal: false,
    latestLeafIndex: 2,
    latestLeafKind,
    latestLineageHash: TEST_HEX_D,
    objectKey,
    tipState,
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
        { ...SIGNED_LOG_PATCH, signedCheckpoint: {} as never },
        "transparency_logs_signed_checkpoint_check",
      ],
      [
        {
          ...SIGNED_LOG_PATCH,
          signedCheckpoint: { ...SAMPLE_CHECKPOINT, treeSize: 2 },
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
          ...SIGNED_LOG_PATCH,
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
          ...WITNESSED_LOG_PATCH,
          witnessedCheckpoint: { ...SAMPLE_CHECKPOINT, treeSize: 0 },
        },
        "transparency_logs_witnessed_checkpoint_check",
      ],
      [
        {
          ...SIGNED_LOG_PATCH,
          signedCheckpoint: { ...SAMPLE_CHECKPOINT, logId: "other-log" },
        },
        "transparency_logs_signed_checkpoint_check",
      ],
      [
        {
          ...WITNESSED_LOG_PATCH,
          witnessedCheckpoint: { ...SAMPLE_CHECKPOINT, logId: "other-log" },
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
        ...WITNESSED_LOG_PATCH,
        sequencedLogRoot: TEST_HEX_B,
        witnessedCheckpoint: SAMPLE_CHECKPOINT,
      })
      .where(eq(transparencyLogs.logId, TEST_LOG_ID));

    await db.insert(transparencyLogObjectTips).values([
      makeTip(),
      makeTip({
        ...nonTerminalTip(
          "attachment_binding_event",
          `attachment-slot:${TEST_ORG_ID}:doc-1:${TEST_HEX_A}`,
          {
            commitmentHash: TEST_HEX_D,
            kind: "slot",
            seenBindingIds: ["bind-1"],
            state: { bindingId: "bind-1", blobId: "blob-1", status: "bound" },
          },
        ),
        latestLeafIndex: 1,
      }),
    ]);

    const invalidTips: readonly Partial<TipInsert>[] = [
      nonTerminalTip("purge_proof", `manifest:document:${TEST_ORG_ID}:doc-1`, {
        commitmentHash: TEST_HEX_D,
        counter: 1,
        kind: "counter",
        leafKind: "purge_proof" as "access_manifest_head",
      }),
      { objectKey: `user:${TEST_OTHER_USER_ID}-empty`, tipState: {} as never },
      {
        objectKey: `user:${TEST_OTHER_USER_ID}-no-hash`,
        tipState: { kind: "terminal", leafKind: "root_identity_pop" } as never,
      },
      {
        objectKey: `user:${TEST_OTHER_USER_ID}-no-kind`,
        tipState: {
          commitmentHash: TEST_HEX_C,
          leafKind: "root_identity_pop",
        } as never,
      },
      nonTerminalTip(
        "access_manifest_head",
        `manifest:document:${TEST_ORG_ID}:doc-slot`,
        {
          commitmentHash: TEST_HEX_D,
          kind: "slot",
          seenBindingIds: [],
          state: { detachedBindingId: "b1", status: "detached" },
        },
      ),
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
      nonTerminalTip(
        "user_device_state_head",
        `device-chain:${TEST_USER_ID}-bad-counter`,
        {
          commitmentHash: TEST_HEX_D,
          counter: 1,
          kind: "counter",
          leafKind: "user_device_state_head" as "access_manifest_head",
        },
      ),
      nonTerminalTip(
        "attachment_binding_event",
        `attachment-slot:${TEST_ORG_ID}:doc-1:${TEST_HEX_B}`,
        {
          commitmentHash: TEST_HEX_D,
          counter: 1,
          kind: "counter",
          leafKind: "attachment_binding_event" as "access_manifest_head",
        },
      ),
      nonTerminalTip(
        "access_manifest_head",
        `manifest:document:${TEST_ORG_ID}:doc-bad-kind`,
        {
          commitmentHash: TEST_HEX_D,
          kind: "terminal",
          leafKind: "access_manifest_head" as "purge_proof",
        },
      ),
    ];
    for (const override of invalidTips) {
      await expectConstraintFailure(
        db.insert(transparencyLogObjectTips).values(makeTip(override)),
        "transparency_log_object_tips_state_object",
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
