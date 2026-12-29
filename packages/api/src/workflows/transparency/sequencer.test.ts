import { describe, expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  transparencyLogPendingLeaves,
  transparencyLogs,
} from "@tearleads/api-shared/schema";
import {
  signTransparencyCheckpoint,
  verifyTransparencyCheckpoint,
} from "@tearleads/crypto/transparency";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import { asc, eq } from "drizzle-orm";
import {
  sequenceAndSignTransparencyLog,
  signTransparencyLogFrontier,
} from "./checkpointSigner";
import type { CanonicalTransparencyLeaf } from "./leafTypes";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import {
  runGetTransparencyCheckpointWorkflow,
  runGetTransparencyConsistencyProofWorkflow,
  runGetTransparencyInclusionProofWorkflow,
  runGetTransparencyTileWorkflow,
} from "./readLog";
import {
  type QuarantinedPendingLeafEvent,
  sequenceTransparencyLogBatch,
} from "./sequencer";
import {
  createTestEd25519KeyPair,
  digestTag,
  provisionTestTransparencyLog,
  testDekLeaf,
  testDocManifestChain,
  testDocManifestLeaf,
} from "./sequencerWitness.testFixtures";
import { runTransparencySequenceAndSignSweep } from "./sequenceSweep";
import {
  referenceRfc6962Root,
  verifyRfc6962ConsistencyProof,
  verifyRfc6962InclusionProof,
} from "./tileEngine.testFixtures";

describe("transparency batch sequencer and outside-lock checkpoint signer", () => {
  test("sequences pending leaves in order, signs outside the DB lock, and serves valid proofs", async () => {
    const provisioned = await provisionTestTransparencyLog({
      prefix: "seq-happy",
    });
    const orgId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const userId = crypto.randomUUID();

    const leaves: readonly CanonicalTransparencyLeaf[] = [
      {
        identityBundleFingerprint: digestTag("bundle-1"),
        leafKind: "root_identity_pop",
        rootRecoveryKeyFingerprint: digestTag("rec-1"),
        rootSigningKeyFingerprint: digestTag("sig-1"),
        statementHash: digestTag("pop-1"),
        userId,
      },
      {
        deviceStateVersion: 1,
        keyEpoch: 1,
        leafKind: "user_device_state_head",
        prevHash: null,
        stateHash: digestTag("dev-1"),
        userEncryptionKeyFingerprint: digestTag("uek-1"),
        userId,
      },
      ...testDocManifestChain({
        docId,
        endEpoch: 2,
        labelPrefix: "happy-man",
        orgId,
      }),
      testDekLeaf({
        docId,
        label: "happy-dek-1",
        linkSetManifestHashLabel: "happy-man-2",
        orgId,
      }),
    ];

    const enqueued = await enqueuePendingTransparencyLeaves(db, {
      leaves,
      logId: provisioned.logId,
    });
    expect(enqueued).toHaveLength(5);

    let sequencedSeenInsideSigner = -1;
    let signedSeenInsideSigner = -1;
    const outcome = await sequenceAndSignTransparencyLog(db, {
      batchSize: 2,
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:00:00.000Z"),
      signCheckpoint: async (signInput) => {
        const [row] = await db
          .select({
            sequencedTreeSize: transparencyLogs.sequencedTreeSize,
            signedTreeSize: transparencyLogs.signedTreeSize,
          })
          .from(transparencyLogs)
          .where(eq(transparencyLogs.logId, provisioned.logId))
          .limit(1);
        sequencedSeenInsideSigner = row?.sequencedTreeSize ?? -1;
        signedSeenInsideSigner = row?.signedTreeSize ?? -1;
        return signTransparencyCheckpoint(signInput);
      },
      signingKey: provisioned.signingKey,
    });

    expect(outcome.batchesRun).toBe(3);
    expect(outcome.hasMorePending).toBe(false);
    expect(outcome.sequencedCount).toBe(5);
    expect(outcome.quarantinedEvents).toEqual([]);
    expect(outcome.signResult).toEqual({
      logId: provisioned.logId,
      signedTreeSize: 5,
      status: "signed",
    });
    expect(sequencedSeenInsideSigner).toBe(5);
    expect(signedSeenInsideSigner).toBe(0);

    const checkpointResp = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    expect(checkpointResp.sequencedTreeSize).toBe(5);
    expect(checkpointResp.signedTreeSize).toBe(5);
    const expectedRoot = referenceRfc6962Root(
      enqueued.map((row) => row.leafHash),
    );
    expect(checkpointResp.signedCheckpoint?.logRoot).toBe(expectedRoot);

    const verified = await verifyTransparencyCheckpoint({
      ...(provisioned.c2spKeyPair
        ? { c2spEd25519PublicKey: provisioned.c2spKeyPair.publicKey }
        : {}),
      checkpointJson: JSON.stringify(checkpointResp.signedCheckpoint),
      logMlDsa87PublicKey: provisioned.signingKey.mlDsa87PublicKey,
    });
    expect(verified.ok).toBe(true);

    const tile0 = await runGetTransparencyTileWorkflow(db, {
      logId: provisioned.logId,
      tileIndex: 0,
      tileLevel: 0,
    });
    expect(tile0.tileWidth).toBe(5);

    const inclusion = await runGetTransparencyInclusionProofWorkflow(db, {
      leafHash: enqueued[3]?.leafHash,
      logId: provisioned.logId,
      treeSize: 5,
    });
    expect(
      verifyRfc6962InclusionProof({
        auditPath: inclusion.auditPath,
        expectedRoot,
        leafHash: inclusion.leafHash,
        leafIndex: inclusion.leafIndex,
        treeSize: 5,
      }),
    ).toBe(true);

    const consistency = await runGetTransparencyConsistencyProofWorkflow(db, {
      first: 2,
      logId: provisioned.logId,
      second: 5,
    });
    expect(
      verifyRfc6962ConsistencyProof({
        firstRoot: referenceRfc6962Root(
          enqueued.slice(0, 2).map((row) => row.leafHash),
        ),
        firstTreeSize: 2,
        nodeHashes: consistency.nodeHashes,
        secondRoot: expectedRoot,
        secondTreeSize: 5,
      }),
    ).toBe(true);
  });

  test("quarantines invalid lineages and post-purge siblings without stalling independent keys", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const provisioned = await provisionTestTransparencyLog({
        prefix: "seq-quarantine",
      });
      const orgId = crypto.randomUUID();
      const badDocId = crypto.randomUUID();
      const purgedDocId = crypto.randomUUID();
      const healthyDocId = crypto.randomUUID();

      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({
            docId: badDocId,
            epoch: 1,
            hashLabel: "bad-m1",
            orgId,
          }),
          testDocManifestLeaf({
            docId: badDocId,
            epoch: 3,
            hashLabel: "bad-m3",
            orgId,
            prevHashLabel: "bad-m1",
          }),
          testDocManifestLeaf({
            docId: badDocId,
            epoch: 2,
            hashLabel: "bad-m2",
            orgId,
            prevHashLabel: "bad-m1",
          }),
          testDekLeaf({
            docId: badDocId,
            label: "bad-dek",
            linkSetManifestHashLabel: "bad-m1",
            orgId,
          }),
          testDocManifestLeaf({
            docId: healthyDocId,
            epoch: 1,
            hashLabel: "ok-m1",
            orgId,
          }),
          testDocManifestLeaf({
            docId: purgedDocId,
            epoch: 1,
            hashLabel: "purge-m1",
            orgId,
          }),
          {
            eventHash: digestTag("purge-ev"),
            leafKind: "purge_proof",
            objectId: purgedDocId,
            objectKind: "document",
            organizationId: orgId,
            prevHash: digestTag("purge-m1"),
            sourceContainerId: null,
          },
          testDekLeaf({
            docId: purgedDocId,
            label: "purge-dek",
            linkSetManifestHashLabel: "purge-m1",
            orgId,
          }),
        ],
        logId: provisioned.logId,
      });

      const alerts: QuarantinedPendingLeafEvent[] = [];
      const batch = await sequenceTransparencyLogBatch(db, {
        logId: provisioned.logId,
        onQuarantinedLeaf: (event) => alerts.push(event),
      });

      expect(batch.status).toBe("sequenced");
      if (batch.status !== "sequenced") {
        throw new Error("expected sequenced batch");
      }
      expect(batch.sequencedCount).toBe(4);
      expect(batch.quarantinedEvents).toHaveLength(4);
      expect(alerts.map((event) => event.reason.split(":")[0])).toEqual([
        "stale_predecessor",
        "quarantined_lineage",
        "quarantined_lineage",
        "unauthorized",
      ]);

      const entries = await db
        .select({
          leafIndex: transparencyLogEntries.leafIndex,
          objectKey: transparencyLogEntries.objectKey,
        })
        .from(transparencyLogEntries)
        .where(eq(transparencyLogEntries.logId, provisioned.logId))
        .orderBy(asc(transparencyLogEntries.leafIndex));
      expect(entries.map((entry) => entry.objectKey)).toEqual([
        `manifest:document:${orgId}:${badDocId}`,
        `manifest:document:${orgId}:${healthyDocId}`,
        `manifest:document:${orgId}:${purgedDocId}`,
        `manifest:document:${orgId}:${purgedDocId}`,
      ]);

      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({
            docId: healthyDocId,
            epoch: 2,
            hashLabel: "ok-m2",
            orgId,
            prevHashLabel: "ok-m1",
          }),
        ],
        logId: provisioned.logId,
      });
      await db.insert(transparencyLogPendingLeaves).values({
        canonicalLeafJson: '{"tampered":true}',
        leafHash: digestTag("fake-hash"),
        leafKind: "access_manifest_head",
        logId: provisioned.logId,
        objectKey: `manifest:document:${orgId}:${crypto.randomUUID()}`,
        organizationId: orgId,
        status: "pending",
        userId: null,
      });

      const batch2 = await sequenceTransparencyLogBatch(db, {
        logId: provisioned.logId,
      });
      expect(batch2.status).toBe("sequenced");
      if (batch2.status !== "sequenced") {
        throw new Error("expected sequenced batch2");
      }
      expect(batch2.sequencedCount).toBe(1);
      expect(batch2.sequencedTreeSize).toBe(5);
      expect(batch2.quarantinedEvents).toHaveLength(1);
      expect(batch2.quarantinedEvents[0]?.reason).toContain("invalid_shape");
    } finally {
      errorSpy.mockRestore();
    }
  });

  test("recovers from crash between sequencing and signing and enforces monotonic signedTreeSize CAS", async () => {
    const provisioned = await provisionTestTransparencyLog({
      prefix: "seq-crash-recovery",
    });
    const orgId = crypto.randomUUID();
    const docId = crypto.randomUUID();

    await enqueuePendingTransparencyLeaves(db, {
      leaves: testDocManifestChain({
        docId,
        endEpoch: 2,
        labelPrefix: "cr-m",
        orgId,
      }),
      logId: provisioned.logId,
    });
    const seqOnly = await sequenceTransparencyLogBatch(db, {
      logId: provisioned.logId,
    });
    expect(seqOnly.status).toBe("sequenced");
    if (seqOnly.status !== "sequenced") {
      throw new Error("expected sequenced seqOnly");
    }
    expect(seqOnly.sequencedTreeSize).toBe(2);
    expect(seqOnly.signedTreeSize).toBe(0);

    const staleSign = await signTransparencyLogFrontier(db, {
      logId: provisioned.logId,
      signCheckpoint: async (signInput) => {
        await enqueuePendingTransparencyLeaves(db, {
          leaves: [
            testDocManifestLeaf({
              docId,
              epoch: 3,
              hashLabel: "cr-m-3",
              orgId,
              prevHashLabel: "cr-m-2",
            }),
          ],
          logId: provisioned.logId,
        });
        await sequenceAndSignTransparencyLog(db, {
          logId: provisioned.logId,
          signingKey: provisioned.signingKey,
        });
        return signTransparencyCheckpoint(signInput);
      },
      signingKey: provisioned.signingKey,
    });
    expect(staleSign).toEqual({
      logId: provisioned.logId,
      signedTreeSize: 3,
      status: "up_to_date",
    });

    const frozenLog = await provisionTestTransparencyLog({
      prefix: "seq-frozen",
      status: "frozen",
    });
    const sweep = await runTransparencySequenceAndSignSweep(db, {
      logIds: [provisioned.logId, frozenLog.logId],
      signingKeysByLogId: new Map([
        [provisioned.logId, provisioned.signingKey],
        [frozenLog.logId, frozenLog.signingKey],
      ]),
    });
    expect(sweep.failed).toBe(0);
    expect(sweep.logsExamined).toBe(2);
    expect(sweep.signedLogs).toBe(1);

    const frozenAfter = await runGetTransparencyCheckpointWorkflow(
      db,
      frozenLog.logId,
    );
    expect(frozenAfter.signedTreeSize).toBe(0);
    expect(frozenAfter.signedCheckpoint).not.toBeNull();
  });

  test("refuses signing when configured C2SP Ed25519 seed disagrees with stored c2spLogVkey", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x51,
      prefix: "seq-bad-c2sp",
    });
    const wrongSeed = createTestEd25519KeyPair(0x52).seed;

    await expect(
      signTransparencyLogFrontier(db, {
        logId: provisioned.logId,
        signingKey: {
          ...provisioned.signingKey,
          c2spEd25519Seed: wrongSeed,
        },
      }),
    ).rejects.toThrow("failed self-verification");
  });

  test("sweep reports missing signing keys and quarantined leaves as failures without skipping healthy logs", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const missingKeyLog = await provisionTestTransparencyLog({
        prefix: "seq-missing-key",
      });
      const quarantinedLog = await provisionTestTransparencyLog({
        prefix: "seq-quarantine-sweep",
      });
      const healthyLog = await provisionTestTransparencyLog({
        prefix: "seq-healthy-sweep",
      });
      const orgId = crypto.randomUUID();
      const docId = crypto.randomUUID();

      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({
            docId,
            epoch: 2,
            hashLabel: "bad-first",
            orgId,
            prevHashLabel: "nonexistent",
          }),
        ],
        logId: quarantinedLog.logId,
      });
      await enqueuePendingTransparencyLeaves(db, {
        leaves: [
          testDocManifestLeaf({ docId, epoch: 1, hashLabel: "good-1", orgId }),
        ],
        logId: healthyLog.logId,
      });

      const reported: ApiDiagnosticOperation[] = [];
      const sweep = await runTransparencySequenceAndSignSweep(db, {
        logIds: [missingKeyLog.logId, quarantinedLog.logId, healthyLog.logId],
        report: (_err, op) => reported.push(op),
        signingKeysByLogId: new Map([
          [quarantinedLog.logId, quarantinedLog.signingKey],
          [healthyLog.logId, healthyLog.signingKey],
        ]),
      });

      expect(sweep).toEqual({
        failed: 2,
        logsExamined: 3,
        quarantinedLeaves: 1,
        sequencedLeaves: 1,
        signedLogs: 2,
      });
      expect(reported).toEqual([
        "transparency.sequence",
        "transparency.sequence",
      ]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
