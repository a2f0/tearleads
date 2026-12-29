import { expect, test } from "bun:test";
import {
  type DatabaseTransaction,
  db,
  getDefaultApiDatabaseKind,
} from "@tearleads/api-shared/postgres";
import {
  transparencyLogPendingLeaves,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  holdPostgresLock,
  waitForPostgresLockWait,
} from "../../../test/helpers/postgresConcurrency";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import { freezeActiveTransparencyLogs } from "./provisionActiveLog";
import { runGetTransparencyCheckpointWorkflow } from "./readLog";
import {
  provisionTestTransparencyLog,
  testDocManifestLeaf,
} from "./sequencerWitness.testFixtures";

const concurrencyTimeoutMs = 30_000;

async function runLockRace<T>(input: {
  readonly acquire: (
    tx: DatabaseTransaction,
    ctx: {
      readonly leaf: ReturnType<typeof testDocManifestLeaf>;
      readonly provisioned: Awaited<
        ReturnType<typeof provisionTestTransparencyLog>
      >;
    },
  ) => Promise<void>;
  readonly hashLabel: string;
  readonly prefix: string;
  readonly queryFragment: string;
  readonly startContender: (ctx: {
    readonly leaf: ReturnType<typeof testDocManifestLeaf>;
    readonly provisioned: Awaited<
      ReturnType<typeof provisionTestTransparencyLog>
    >;
  }) => Promise<T>;
}): Promise<{
  readonly provisioned: Awaited<
    ReturnType<typeof provisionTestTransparencyLog>
  >;
  readonly result: T;
}> {
  const provisioned = await provisionTestTransparencyLog({
    prefix: input.prefix,
  });
  const leaf = testDocManifestLeaf({
    docId: crypto.randomUUID(),
    epoch: 1,
    hashLabel: input.hashLabel,
    orgId: crypto.randomUUID(),
  });
  const ctx = { leaf, provisioned };
  const lock = await holdPostgresLock((tx) => input.acquire(tx, ctx));
  let contender: Promise<T> | null = null;
  try {
    contender = input.startContender(ctx);
    await waitForPostgresLockWait({
      blockerPid: lock.backendPid,
      queryFragment: input.queryFragment,
    });
  } finally {
    await lock.release();
  }
  return { provisioned, result: await contender };
}

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "freezeActiveTransparencyLogs waits for an uncommitted enqueue (FOR KEY SHARE), then drains and signs it before freezing",
  async () => {
    const { provisioned, result: frozen } = await runLockRace({
      acquire: async (tx, { leaf, provisioned: log }) => {
        const inserted = await enqueuePendingTransparencyLeaves(tx, {
          leaves: [leaf],
          logId: log.logId,
        });
        expect(inserted).toHaveLength(1);
      },
      hashLabel: "pg-enq-1",
      prefix: "pg-freeze-enq-first",
      queryFragment: "for update",
      startContender: ({ provisioned: log }) =>
        freezeActiveTransparencyLogs(db, {
          logIds: [log.logId],
          signingConfigs: new Map([[log.logId, log.signingKey]]),
        }),
    });
    expect(frozen).toEqual([provisioned.logId]);

    const cp = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    expect(cp.status).toBe("frozen");
    expect(cp.sequencedTreeSize).toBe(1);
    expect(cp.signedTreeSize).toBe(1);

    const queueRows = await db
      .select({ status: transparencyLogPendingLeaves.status })
      .from(transparencyLogPendingLeaves)
      .where(eq(transparencyLogPendingLeaves.logId, provisioned.logId));
    expect(queueRows).toEqual([{ status: "sequenced" }]);
  },
  concurrencyTimeoutMs,
);

test.skipIf(getDefaultApiDatabaseKind() !== "postgres")(
  "enqueuePendingTransparencyLeaves waiting behind a FOR UPDATE freeze re-checks status=active under EPQ and inserts zero rows",
  async () => {
    const { provisioned, result: inserted } = await runLockRace({
      acquire: async (tx, { provisioned: log }) => {
        await tx
          .select({ logId: transparencyLogs.logId })
          .from(transparencyLogs)
          .where(eq(transparencyLogs.logId, log.logId))
          .for("update");
        await tx
          .update(transparencyLogs)
          .set({ status: "frozen", updatedAt: new Date() })
          .where(eq(transparencyLogs.logId, log.logId));
      },
      hashLabel: "pg-frz-1",
      prefix: "pg-freeze-first",
      queryFragment: "FOR KEY SHARE",
      startContender: ({ leaf, provisioned: log }) =>
        enqueuePendingTransparencyLeaves(db, {
          leaves: [leaf],
          logId: log.logId,
        }),
    });
    expect(inserted).toEqual([]);

    const rows = await db
      .select({ pendingSeq: transparencyLogPendingLeaves.pendingSeq })
      .from(transparencyLogPendingLeaves)
      .where(eq(transparencyLogPendingLeaves.logId, provisioned.logId));
    expect(rows).toEqual([]);
  },
  concurrencyTimeoutMs,
);
