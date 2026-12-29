import { describe, expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { transparencyLogPendingLeaves } from "@tearleads/api-shared/schema";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import { and, eq } from "drizzle-orm";
import { signTransparencyLogFrontier } from "./checkpointSigner";
import { prepareCanonicalTransparencyLeaf } from "./leafValidate";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import { buildTransparencyProofEnvelope } from "./proofEnvelope";
import { sequenceTransparencyLogBatch } from "./sequencer";
import {
  createTestWitnessTarget,
  provisionTestTransparencyLog,
  testDocManifestLeaf,
  witnessCurrentFrontierForTest,
} from "./sequencerWitness.testFixtures";

describe("buildTransparencyProofEnvelope hardening", () => {
  test("reports read-triggered quarantines to diagnostics, separates pending 503 from quarantined 409, and resolves signingKey lazily", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const provisioned = await provisionTestTransparencyLog({
        c2spFillByte: 0x66,
        prefix: "proof-hardening",
      });
      const witness = createTestWitnessTarget("w-hard.example/v1", 0x77);
      const t0 = new Date("2026-12-29T12:20:00.000Z");
      await signTransparencyLogFrontier(db, {
        logId: provisioned.logId,
        now: t0,
        signingKey: provisioned.signingKey,
      });
      await witnessCurrentFrontierForTest(provisioned, witness, t0);

      const orgId = crypto.randomUUID();
      const docId = crypto.randomUUID();
      const validLeaf = testDocManifestLeaf({
        docId,
        epoch: 1,
        hashLabel: "good-1",
        orgId,
      });
      const badLeaf = testDocManifestLeaf({
        docId: crypto.randomUUID(),
        epoch: 2,
        hashLabel: "bad-quarantine",
        orgId,
        prevHashLabel: "nonexistent-parent",
      });
      const validHash = (await prepareCanonicalTransparencyLeaf(validLeaf))
        .leafHash;
      const badHash = (await prepareCanonicalTransparencyLeaf(badLeaf))
        .leafHash;

      await enqueuePendingTransparencyLeaves(db, {
        leaves: [validLeaf, badLeaf],
        logId: provisioned.logId,
      });

      // Without a signing key, a still-pending leaf fails with retryable 503 (not 409).
      await expect(
        buildTransparencyProofEnvelope({
          db,
          logId: provisioned.logId,
          requiredLeafHashes: [validHash],
        }),
      ).rejects.toMatchObject({ status: 503 });

      // Read-triggered drain reports the quarantined leaf to diagnostics and
      // succeeds for the valid leaf.
      const reported: {
        readonly message: string;
        readonly op: ApiDiagnosticOperation;
      }[] = [];
      let resolverCalls = 0;
      const env = await buildTransparencyProofEnvelope({
        db,
        logId: provisioned.logId,
        now: new Date("2026-12-29T12:21:00.000Z"),
        reportFailure: (error, op) => {
          reported.push({
            message: error instanceof Error ? error.message : String(error),
            op,
          });
        },
        requiredLeafHashes: [validHash],
        signingKey: () => {
          resolverCalls += 1;
          return provisioned.signingKey;
        },
      });
      expect(env.logs[0]?.inclusions[0]?.leafHash).toBe(validHash);
      expect(resolverCalls).toBe(1);
      expect(reported).toHaveLength(1);
      expect(reported[0]?.op).toBe("transparency.sequence");
      expect(reported[0]?.message).toContain("Transparency leaf quarantined");

      // Once the leaf is already signed, reading it must NOT call signingKey().
      const cachedEnv = await buildTransparencyProofEnvelope({
        db,
        logId: provisioned.logId,
        requiredLeafHashes: [validHash],
        signingKey: () => {
          resolverCalls += 1;
          return provisioned.signingKey;
        },
      });
      expect(cachedEnv.logs[0]?.inclusions[0]?.leafHash).toBe(validHash);
      expect(resolverCalls).toBe(1);

      // The quarantined leaf is permanently refused with 409 (not retryable 503).
      await expect(
        buildTransparencyProofEnvelope({
          db,
          logId: provisioned.logId,
          requiredLeafHashes: [badHash],
        }),
      ).rejects.toMatchObject({ status: 409 });

      // A sequenced-but-unsigned leaf (no signing key) fails with retryable 503.
      const unsignedLeaf = testDocManifestLeaf({
        docId,
        epoch: 2,
        hashLabel: "good-2",
        orgId,
        prevHashLabel: "good-1",
      });
      const unsignedHash = (
        await prepareCanonicalTransparencyLeaf(unsignedLeaf)
      ).leafHash;
      await enqueuePendingTransparencyLeaves(db, {
        leaves: [unsignedLeaf],
        logId: provisioned.logId,
      });
      await sequenceTransparencyLogBatch(db, { logId: provisioned.logId });
      await expect(
        buildTransparencyProofEnvelope({
          db,
          logId: provisioned.logId,
          requiredLeafHashes: [unsignedHash],
        }),
      ).rejects.toMatchObject({ status: 503 });

      // Even while an unrelated sequenced leaf is unsigned and signing fails,
      // an already-signed leaf is served without draining or invoking signing.
      const failingSign = async () => {
        throw new Error("simulated checkpoint signing outage");
      };
      const stillServed = await buildTransparencyProofEnvelope({
        db,
        logId: provisioned.logId,
        requiredLeafHashes: [validHash],
        signCheckpoint: failingSign,
        signingKey: () => {
          resolverCalls += 1;
          return provisioned.signingKey;
        },
      });
      expect(stillServed.logs[0]?.inclusions[0]?.leafHash).toBe(validHash);
      expect(resolverCalls).toBe(1);

      // Requesting the unsigned leaf when checkpoint signing throws surfaces
      // a retryable 503 TransparencyLogError preserving the underlying cause.
      let drainErr: unknown;
      try {
        await buildTransparencyProofEnvelope({
          db,
          logId: provisioned.logId,
          requiredLeafHashes: [unsignedHash],
          signCheckpoint: failingSign,
          signingKey: provisioned.signingKey,
        });
      } catch (error) {
        drainErr = error;
      }
      expect(drainErr).toMatchObject({
        name: "TransparencyLogError",
        status: 503,
      });
      expect((drainErr as Error).cause).toBeInstanceOf(Error);

      // Throwing inside the signingKey resolver also surfaces a 503 with cause.
      let keyResolverErr: unknown;
      try {
        await buildTransparencyProofEnvelope({
          db,
          logId: provisioned.logId,
          requiredLeafHashes: [unsignedHash],
          signingKey: () => {
            throw new Error("bad signing config JSON");
          },
        });
      } catch (error) {
        keyResolverErr = error;
      }
      expect(keyResolverErr).toMatchObject({
        name: "TransparencyLogError",
        status: 503,
      });
      expect((keyResolverErr as Error).cause).toBeInstanceOf(Error);

      // A leaf whose queue row transitioned concurrently to `sequenced` after
      // the entries snapshot still returns retryable 503 (never permanent 409).
      const concurrentLeaf = testDocManifestLeaf({
        docId,
        epoch: 3,
        hashLabel: "good-3-concurrent",
        orgId,
        prevHashLabel: "good-2",
      });
      const concurrentHash = (
        await prepareCanonicalTransparencyLeaf(concurrentLeaf)
      ).leafHash;
      await enqueuePendingTransparencyLeaves(db, {
        leaves: [concurrentLeaf],
        logId: provisioned.logId,
      });
      await db
        .update(transparencyLogPendingLeaves)
        .set({
          processedAt: new Date("2026-12-29T12:22:00.000Z"),
          sequencedLeafIndex: 99,
          status: "sequenced",
        })
        .where(
          and(
            eq(transparencyLogPendingLeaves.logId, provisioned.logId),
            eq(transparencyLogPendingLeaves.leafHash, concurrentHash),
          ),
        );
      await expect(
        buildTransparencyProofEnvelope({
          db,
          logId: provisioned.logId,
          requiredLeafHashes: [concurrentHash],
        }),
      ).rejects.toMatchObject({ status: 503 });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
