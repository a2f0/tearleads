import { describe, expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  type TransparencyStoredCheckpoint,
  transparencyLogs,
  transparencyLogTiles,
} from "@tearleads/api-shared/schema";
import { signTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import { eq } from "drizzle-orm";
import {
  sequenceAndSignTransparencyLog,
  signTransparencyLogFrontier,
} from "./checkpointSigner";
import type { TransparencyLogWitnessPolicyConfig } from "./config";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import { runGetTransparencyCheckpointWorkflow } from "./readLog";
import { sequenceTransparencyLogBatch } from "./sequencer";
import {
  cosignWitnessResponse,
  createTestWitnessTarget,
  loadSignedC2spNoteForTest,
  provisionTestTransparencyLog,
  testDocManifestLeaf,
  wrapWorkersFetch,
} from "./sequencerWitness.testFixtures";
import { runTransparencySequenceAndSignSweep } from "./sequenceSweep";
import type { WitnessFetchFn } from "./witnessClient";
import {
  runTransparencyWitnessSweep,
  witnessTransparencyLogCheckpoint,
} from "./witnessing";

describe("transparency witnessing CAS monotonicity, equivocation, and log lifecycle guards", () => {
  test("never regresses witnessedTreeSize under concurrent witnessing rounds", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x65,
      prefix: "wit-cas",
    });
    const orgId = crypto.randomUUID();
    const docId = crypto.randomUUID();

    await enqueuePendingTransparencyLeaves(db, {
      leaves: [
        testDocManifestLeaf({ docId, epoch: 1, hashLabel: "cas-m1", orgId }),
      ],
      logId: provisioned.logId,
    });
    await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:00:00.000Z"),
      signingKey: provisioned.signingKey,
    });

    const note1 = await loadSignedC2spNoteForTest(provisioned);

    const w1 = createTestWitnessTarget("w1.cas/v1", 0xa1);
    const policy: TransparencyLogWitnessPolicyConfig = {
      logId: provisioned.logId,
      maxColludingFaults: 0,
      requestTimeoutMs: 5_000,
      requiredWitnesses: 1,
      witnesses: [w1.target],
    };
    const t1 = new Date("2026-12-29T12:01:00.000Z");
    const ts1 = Math.floor(t1.getTime() / 1000);

    const slowFetchForSize1: WitnessFetchFn = async () => {
      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({
            docId,
            epoch: 2,
            hashLabel: "cas-m2",
            orgId,
            prevHashLabel: "cas-m1",
          }),
        ],
        logId: provisioned.logId,
      });
      await sequenceAndSignTransparencyLog(db, {
        logId: provisioned.logId,
        now: new Date("2026-12-29T12:01:10.000Z"),
        signingKey: provisioned.signingKey,
      });
      const note2 = await loadSignedC2spNoteForTest(provisioned);
      const fastRound = await witnessTransparencyLogCheckpoint(db, {
        fetchFn: wrapWorkersFetch(async () =>
          cosignWitnessResponse({
            keyPair: w1.keyPair,
            noteBody: note2.noteBody,
            timestampUnixSeconds: ts1 + 10,
            witnessId: w1.target.witnessId,
          }),
        ),
        logId: provisioned.logId,
        now: new Date("2026-12-29T12:01:10.000Z"),
        policy,
      });
      expect(fastRound).toMatchObject({
        status: "witnessed",
        treeSize: 2,
      });

      return cosignWitnessResponse({
        keyPair: w1.keyPair,
        noteBody: note1.noteBody,
        timestampUnixSeconds: ts1,
        witnessId: w1.target.witnessId,
      });
    };

    const slowSweep = await runTransparencyWitnessSweep(db, {
      fetchFn: wrapWorkersFetch(slowFetchForSize1),
      logIds: [provisioned.logId],
      now: t1,
      policiesByLogId: new Map([[provisioned.logId, policy]]),
    });
    expect(slowSweep).toEqual({
      failed: 0,
      logsExamined: 1,
      quietLogRefreshes: 0,
      skippedPqOnly: 0,
      witnessedLogs: 0,
    });

    const staleRound = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: wrapWorkersFetch(async () =>
        cosignWitnessResponse({
          keyPair: w1.keyPair,
          noteBody: (await loadSignedC2spNoteForTest(provisioned)).noteBody,
          timestampUnixSeconds: ts1 + 10,
          witnessId: w1.target.witnessId,
        }),
      ),
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:01:05.000Z"),
      policy,
    });
    expect(staleRound).toMatchObject({
      quietLogRefresh: true,
      status: "superseded",
      treeSize: 2,
    });

    const finalState = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    expect(finalState.witnessedTreeSize).toBe(2);
    expect(finalState.witnessedCheckpoint?.treeSize).toBe(2);
  });

  test("refuses equal-size equivocation when signedCheckpoint and witnessedCheckpoint disagree on logRoot", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x66,
      prefix: "wit-equiv",
    });
    const orgId = crypto.randomUUID();
    const docId = crypto.randomUUID();

    await enqueuePendingTransparencyLeaves(db, {
      leaves: [
        testDocManifestLeaf({ docId, epoch: 1, hashLabel: "eq-m1", orgId }),
      ],
      logId: provisioned.logId,
    });
    await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      signingKey: provisioned.signingKey,
    });
    const { signedCheckpoint } = await loadSignedC2spNoteForTest(provisioned);

    const conflictingWitnessed: TransparencyStoredCheckpoint = {
      ...signedCheckpoint,
      logRoot: "ff".repeat(32),
    };
    await db
      .update(transparencyLogs)
      .set({
        witnessedAt: new Date("2026-12-29T12:00:00.000Z"),
        witnessedCheckpoint: conflictingWitnessed,
        witnessedTreeSize: 1,
      })
      .where(eq(transparencyLogs.logId, provisioned.logId));

    const w1 = createTestWitnessTarget("w1.equiv/v1", 0xa2);
    await expect(
      witnessTransparencyLogCheckpoint(db, {
        fetchFn: async () =>
          new Response("should not be called", { status: 500 }),
        logId: provisioned.logId,
        policy: {
          logId: provisioned.logId,
          maxColludingFaults: 0,
          requestTimeoutMs: 5_000,
          requiredWitnesses: 1,
          witnesses: [w1.target],
        },
      }),
    ).rejects.toThrow("Equivocation detected");
  });

  test("skips sequencing on non-active logs (frozen, retired, draft, aborted)", async () => {
    for (const status of ["frozen", "retired", "draft", "aborted"] as const) {
      const log = await provisionTestTransparencyLog({
        prefix: `seq-${status}`,
        status,
      });
      const result = await sequenceTransparencyLogBatch(db, {
        logId: log.logId,
      });
      expect(result).toMatchObject({
        logStatus: status,
        sequencedCount: 0,
        status: "skipped_inactive",
      });
    }
    const missingId = `transparency.tearleads.com/v1/test/missing-${crypto.randomUUID()}`;
    expect(
      await sequenceTransparencyLogBatch(db, { logId: missingId }),
    ).toEqual({ logId: missingId, status: "not_found" });
  });

  test("self-verifies ML-DSA-87 checkpoints for PQ-only logs before persisting", async () => {
    const pqOnly = await provisionTestTransparencyLog({
      c2spFillByte: null,
      prefix: "seq-bad-pq",
    });
    await expect(
      signTransparencyLogFrontier(db, {
        logId: pqOnly.logId,
        signCheckpoint: async (signInput) => {
          const real = await signTransparencyCheckpoint(signInput);
          const parsed = JSON.parse(real.checkpointJson) as Record<
            string,
            unknown
          >;
          return {
            ...real,
            checkpointJson: JSON.stringify({
              ...parsed,
              logRoot: "aa".repeat(32),
            }),
          };
        },
        signingKey: pqOnly.signingKey,
      }),
    ).rejects.toThrow("failed self-verification");
  });

  test("preserves sequenced totals on signing error and signs committed frontier when later drain batch fails", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const provisioned = await provisionTestTransparencyLog({
        prefix: "seq-sign-err",
      });
      const orgId = crypto.randomUUID();
      const docId = crypto.randomUUID();
      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({ docId, epoch: 1, hashLabel: "se-m1", orgId }),
        ],
        logId: provisioned.logId,
      });

      const sweep = await runTransparencySequenceAndSignSweep(db, {
        logIds: [provisioned.logId],
        signCheckpoint: async () => {
          throw new Error("simulated HSM outage");
        },
        signingKeysByLogId: new Map([
          [provisioned.logId, provisioned.signingKey],
        ]),
      });
      expect(sweep).toEqual({
        failed: 1,
        logsExamined: 1,
        quarantinedLeaves: 0,
        sequencedLeaves: 1,
        signedLogs: 0,
      });

      const afterFirst = await runGetTransparencyCheckpointWorkflow(
        db,
        provisioned.logId,
      );
      expect(afterFirst.sequencedTreeSize).toBe(1);
      expect(afterFirst.signedTreeSize).toBe(0);

      // Commit batch 1 (sequencedTreeSize = 1), then delete the level-0 tile
      // before batch 2 so draining throws mid-sweep; verify recovery signing
      // still signs the committed frontier (treeSize = 1) before rethrowing.
      const recoveryLog = await provisionTestTransparencyLog({
        prefix: "seq-drain-err",
      });
      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({ docId, epoch: 1, hashLabel: "dr-m1", orgId }),
        ],
        logId: recoveryLog.logId,
      });
      await sequenceTransparencyLogBatch(db, { logId: recoveryLog.logId });
      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({
            docId,
            epoch: 2,
            hashLabel: "dr-m2",
            orgId,
            prevHashLabel: "dr-m1",
          }),
        ],
        logId: recoveryLog.logId,
      });
      await db
        .delete(transparencyLogTiles)
        .where(eq(transparencyLogTiles.logId, recoveryLog.logId));

      const recoverySweep = await runTransparencySequenceAndSignSweep(db, {
        logIds: [recoveryLog.logId],
        signingKeysByLogId: new Map([
          [recoveryLog.logId, recoveryLog.signingKey],
        ]),
      });
      expect(recoverySweep).toEqual({
        failed: 1,
        logsExamined: 1,
        quarantinedLeaves: 0,
        sequencedLeaves: 0,
        signedLogs: 1,
      });

      const afterDrainError = await runGetTransparencyCheckpointWorkflow(
        db,
        recoveryLog.logId,
      );
      expect(afterDrainError.signedTreeSize).toBe(1);
      expect(afterDrainError.signedCheckpoint?.treeSize).toBe(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
