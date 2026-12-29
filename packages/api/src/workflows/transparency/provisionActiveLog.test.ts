import { describe, expect, test } from "bun:test";
import { createDefaultManagedApiDatabase } from "@tearleads/api-shared/postgres";
import {
  organizations,
  transparencyLogPendingLeaves,
  transparencyLogs,
  users,
} from "@tearleads/api-shared/schema";
import { generateSigningKeyPair } from "@tearleads/crypto";
import { signTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import { TransparencyCheckpointResponseSchema } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  deriveC2spLogVkeyFromSeed,
  reconstructC2spSignedNote,
} from "./c2spNote";
import { readTransparencySigningConfigFromEnv } from "./config";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import {
  assertDisabledTransparencyLogReady,
  ensureActiveTransparencyLog,
  ensureActiveTransparencyLogFromEnv,
  freezeActiveTransparencyLogs,
} from "./provisionActiveLog";
import { runGetTransparencyCheckpointWorkflow } from "./readLog";
import {
  createTestEd25519KeyPair,
  createTestWitnessTarget,
  testDocManifestLeaf,
} from "./sequencerWitness.testFixtures";
import { runTransparencySequenceAndSignSweep } from "./sequenceSweep";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";
import { runTransparencyWitnessSweep } from "./witnessing";

function makeSigningEnv(input: {
  readonly c2spSeedByte?: number | undefined;
  readonly logId: string;
  readonly mlDsaSeedByte: number;
}): NodeJS.ProcessEnv {
  const c2spSeedByte = input.c2spSeedByte ?? 0x55;
  const entry = {
    c2spEd25519SeedBase64: Buffer.alloc(32, c2spSeedByte).toString("base64"),
    logId: input.logId,
    mlDsa87SeedBase64: Buffer.alloc(32, input.mlDsaSeedByte).toString("base64"),
  };
  const witness = createTestWitnessTarget("w-prov.example/v1", 0x5a);
  return {
    TRANSPARENCY_ACTIVE_LOG_ID: input.logId,
    TRANSPARENCY_LOG_SIGNING_CONFIG_JSON: JSON.stringify([entry]),
    TRANSPARENCY_WITNESS_CONFIG_JSON: JSON.stringify([
      {
        logId: input.logId,
        maxColludingFaults: 0,
        requiredWitnesses: 1,
        witnesses: [
          {
            submissionUrl: "https://w-prov.example/v1",
            vkey: witness.vkey,
          },
        ],
      },
    ]),
  };
}

async function withFreshMigratedDb<T>(
  run: (
    db: ReturnType<typeof createDefaultManagedApiDatabase>["db"],
  ) => Promise<T>,
): Promise<T> {
  const managed = createDefaultManagedApiDatabase({ API_DATABASE: "memory" });
  try {
    await managed.migrate();
    return await run(managed.db);
  } finally {
    await managed.close();
  }
}

describe("ensureActiveTransparencyLog", () => {
  test("creates a greenfield active log on an empty DB matching Rust C2SP signing and verifies idempotently", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/greenfield";
      const env = makeSigningEnv({
        c2spSeedByte: 0x62,
        logId,
        mlDsaSeedByte: 0x61,
      });

      const created = await ensureActiveTransparencyLogFromEnv(isolatedDb, env);
      if (!created) {
        throw new Error("expected active transparency log to be created");
      }
      expect(created.status).toBe("created");
      expect(created.c2spLogVkey).toStartWith(`${logId}+`);

      const mlDsa = generateSigningKeyPair(new Uint8Array(32).fill(0x61));
      const ed25519Seed = new Uint8Array(32).fill(0x62);
      const rustSigned = await signTransparencyCheckpoint({
        c2spEd25519Seed: ed25519Seed,
        issuedAt: "2026-12-29T12:00:00.000Z",
        logId,
        logMlDsa87PublicKey: mlDsa.signingPublicKey,
        logMlDsa87SecretKey: mlDsa.signingPrivateKey,
        logRoot: RFC6962_EMPTY_TREE_HASH,
        treeSize: 0,
      });
      const parsedCp = TransparencyCheckpointResponseSchema.parse(
        JSON.parse(rustSigned.checkpointJson),
      );
      const reconstructed = reconstructC2spSignedNote(
        parsedCp,
        created.c2spLogVkey ?? "",
      );
      expect(reconstructed.signedNote).toBe(rustSigned.c2spSignedNote ?? "");

      const verified = await ensureActiveTransparencyLogFromEnv(
        isolatedDb,
        env,
      );
      expect(verified).toEqual({ ...created, status: "verified" });
    });
  });

  test("refuses non-active status, key mismatches, and auto-creating a second logId without a genesis snapshot", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/refuse-1";
      const env = makeSigningEnv({
        c2spSeedByte: 0x72,
        logId,
        mlDsaSeedByte: 0x71,
      });
      await ensureActiveTransparencyLogFromEnv(isolatedDb, env);

      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({
            c2spSeedByte: 0x73,
            logId: "transparency.tearleads.com/v1/test/refuse-2",
            mlDsaSeedByte: 0x74,
          }),
        ),
      ).rejects.toThrow("genesis snapshot with sourceCheckpoint");

      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({ c2spSeedByte: 0x72, logId, mlDsaSeedByte: 0x99 }),
        ),
      ).rejects.toThrow("ML-DSA-87 key fingerprint");

      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({ c2spSeedByte: 0x98, logId, mlDsaSeedByte: 0x71 }),
        ),
      ).rejects.toThrow("c2spLogVkey");

      await isolatedDb
        .update(transparencyLogs)
        .set({ status: "retired" })
        .where(eq(transparencyLogs.logId, logId));

      await expect(
        ensureActiveTransparencyLogFromEnv(isolatedDb, env),
      ).rejects.toThrow("status 'retired'");
    });
  });

  test("freezeActiveTransparencyLogs loops multi-batch drains before freezing, refuses freezing pending leaves without a key, skips witness alerts on frozen opt-out, and alerts on stranded pending rows", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/opt-out";
      const env = makeSigningEnv({
        c2spSeedByte: 0x77,
        logId,
        mlDsaSeedByte: 0x76,
      });
      await ensureActiveTransparencyLogFromEnv(isolatedDb, env);
      const orgId = crypto.randomUUID();
      const docId = crypto.randomUUID();

      for (const [seeds, expectedError] of [
        [new Map(), "no matching signing key"],
        [
          readTransparencySigningConfigFromEnv(
            makeSigningEnv({ c2spSeedByte: 0x77, logId, mlDsaSeedByte: 0x99 }),
          ),
          "ML-DSA-87 key fingerprint",
        ],
        [
          readTransparencySigningConfigFromEnv(
            makeSigningEnv({ c2spSeedByte: 0x98, logId, mlDsaSeedByte: 0x76 }),
          ),
          "c2spLogVkey",
        ],
      ] as const) {
        await expect(
          assertDisabledTransparencyLogReady(isolatedDb, {
            expectOptOut: true,
            signingConfigs: seeds,
          }),
        ).rejects.toThrow(expectedError);
      }

      // Enqueueing against a missing logId throws rather than dropping leaves.
      await expect(
        enqueuePendingTransparencyLeaves(isolatedDb, {
          leaves: [
            testDocManifestLeaf({ docId, epoch: 1, hashLabel: "miss", orgId }),
          ],
          logId: "transparency.tearleads.com/v1/test/does-not-exist",
        }),
      ).rejects.toThrow("does not exist");

      // Enqueue 5 chained leaves (exceeds batchSize=1 * maxBatchesPerCall=2).
      await enqueuePendingTransparencyLeaves(isolatedDb, {
        leaves: Array.from({ length: 5 }, (_, index) =>
          testDocManifestLeaf({
            docId,
            epoch: index + 1,
            hashLabel: `frz-${index + 1}`,
            orgId,
            ...(index > 0 ? { prevHashLabel: `frz-${index}` } : {}),
          }),
        ),
        logId,
      });

      // Pre-publish opt-out check refuses when disabled without reset flag,
      // and refuses opt-out when pending leaves lack a signing key.
      await expect(
        assertDisabledTransparencyLogReady(isolatedDb, {
          expectOptOut: false,
        }),
      ).rejects.toThrow("still has active row");
      await expect(
        assertDisabledTransparencyLogReady(isolatedDb, {
          expectOptOut: true,
          signingConfigs: new Map(),
        }),
      ).rejects.toThrow("no matching signing key");

      // Missing signing key while pending leaves exist must refuse and keep log active.
      await expect(
        freezeActiveTransparencyLogs(isolatedDb, { signingConfigs: new Map() }),
      ).rejects.toThrow("without a signing key");
      const [stillActive] = await isolatedDb
        .select({ status: transparencyLogs.status })
        .from(transparencyLogs)
        .where(eq(transparencyLogs.logId, logId));
      expect(stillActive?.status).toBe("active");

      const signingConfigs = readTransparencySigningConfigFromEnv(env);
      await assertDisabledTransparencyLogReady(isolatedDb, {
        expectOptOut: true,
        signingConfigs,
      });
      expect(
        await freezeActiveTransparencyLogs(isolatedDb, {
          batchSize: 1,
          maxBatchesPerCall: 2,
          signingConfigs,
        }),
      ).toEqual([logId]);
      await assertDisabledTransparencyLogReady(isolatedDb, {
        expectOptOut: false,
      });

      const cp = await runGetTransparencyCheckpointWorkflow(isolatedDb, logId);
      expect(cp.sequencedTreeSize).toBe(5);
      expect(cp.signedTreeSize).toBe(5);

      await expect(
        ensureActiveTransparencyLogFromEnv(isolatedDb, env),
      ).rejects.toThrow("status 'frozen'");

      // Frozen log without a configured witness policy does not fail the sweep.
      const witnessSweep = await runTransparencyWitnessSweep(isolatedDb, {
        logIds: [logId],
        policiesByLogId: new Map(),
      });
      expect(witnessSweep.failed).toBe(0);

      // Enqueueing against a frozen log inserts 0 rows (no leaves stranded by
      // stale Workers racing opt-out).
      const racingEnqueue = await enqueuePendingTransparencyLeaves(isolatedDb, {
        leaves: [
          testDocManifestLeaf({
            docId,
            epoch: 6,
            hashLabel: "frz-6",
            orgId,
            prevHashLabel: "frz-5",
          }),
        ],
        logId,
      });
      expect(racingEnqueue).toEqual([]);

      // A manually stranded pending row on a frozen log is still reported as a
      // sweep failure instead of being silently ignored.
      await isolatedDb.insert(transparencyLogPendingLeaves).values({
        canonicalLeafJson: "{}",
        leafHash: "ab".repeat(32),
        leafKind: "access_manifest_head",
        logId,
        objectKey: `manifest:document:${orgId}:${docId}`,
        organizationId: orgId,
        status: "pending",
      });
      const reported: string[] = [];
      const seqSweep = await runTransparencySequenceAndSignSweep(isolatedDb, {
        logIds: [logId],
        report: (error) => {
          reported.push(error instanceof Error ? error.message : String(error));
        },
        signingKeysByLogId: signingConfigs,
      });
      expect(seqSweep.failed).toBe(1);
      expect(reported.some((m) => m.includes("stranded pending leaves"))).toBe(
        true,
      );
    });
  });

  test("refuses auto-provisioning at tree size 0 on a populated database (existing users or organizations)", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const orgId = crypto.randomUUID();
      await isolatedDb.insert(organizations).values({
        adminGroupId: crypto.randomUUID(),
        id: orgId,
        memberGroupId: crypto.randomUUID(),
        rootContainerId: crypto.randomUUID(),
      });
      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({
            logId: "transparency.tearleads.com/v1/test/populated-org",
            mlDsaSeedByte: 0x83,
          }),
        ),
      ).rejects.toThrow("populated database (organizations exist)");

      await isolatedDb.insert(users).values({
        defaultOrganizationId: orgId,
        encapsulationKeyFingerprint: "b".repeat(64),
        encapsulationPublicKey: "pk",
        fingerprint: "a".repeat(64),
        id: crypto.randomUUID(),
        signingPublicKey: "spk",
      });
      await expect(
        ensureActiveTransparencyLogFromEnv(
          isolatedDb,
          makeSigningEnv({
            logId: "transparency.tearleads.com/v1/test/populated-user",
            mlDsaSeedByte: 0x84,
          }),
        ),
      ).rejects.toThrow("populated database (users exist)");
    });
  });

  test("refuses witness policy that reuses the log's own C2SP Ed25519 key", async () => {
    await withFreshMigratedDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/wit-reuse";
      const mlDsa = generateSigningKeyPair(new Uint8Array(32).fill(0x81));
      const ed = createTestEd25519KeyPair(0x82);
      const derived = deriveC2spLogVkeyFromSeed(logId, ed.seed);
      expect(Buffer.from(derived.publicKey)).toEqual(Buffer.from(ed.publicKey));

      await expect(
        ensureActiveTransparencyLog(isolatedDb, {
          logId,
          signingKey: {
            c2spEd25519Seed: ed.seed,
            logId,
            mlDsa87PublicKey: mlDsa.signingPublicKey,
            mlDsa87SecretKey: mlDsa.signingPrivateKey,
          },
          witnessPolicy: {
            logId,
            maxColludingFaults: 0,
            requestTimeoutMs: 5000,
            requiredWitnesses: 1,
            witnesses: [
              {
                ed25519PublicKey: ed.publicKey,
                submissionUrl: "https://witness.example/v1",
                witnessId: "witness.example/v1",
              },
            ],
          },
        }),
      ).rejects.toThrow("reuse the log's C2SP Ed25519 key");
    });
  });
});
