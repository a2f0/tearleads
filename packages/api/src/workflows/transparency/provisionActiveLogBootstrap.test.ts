import { describe, expect, test } from "bun:test";
import { transparencyLogs } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import { bootstrapActiveTransparencyLogWitness } from "./bootstrapWitness";
import { readTransparencySigningConfigFromEnv } from "./config";
import { ensureActiveTransparencyLogFromEnv } from "./provisionActiveLog";
import {
  cosignWitnessResponse,
  makeTestTransparencyProvisionEnv,
  withFreshMigratedTransparencyDb,
  wrapWorkersFetch,
} from "./sequencerWitness.testFixtures";
import { RFC6962_EMPTY_TREE_HASH } from "./tileEngine";

describe("bootstrapActiveTransparencyLogWitness", () => {
  test("bootstraps treeSize=0 witnessing, fails closed on witness outage, stays idempotent, and tolerates concurrent cron supersede", async () => {
    await withFreshMigratedTransparencyDb(async (isolatedDb) => {
      const logId = "transparency.tearleads.com/v1/test/bootstrap";
      const { env, witness } = makeTestTransparencyProvisionEnv({
        c2spSeedByte: 0x64,
        logId,
        mlDsaSeedByte: 0x63,
        witnessId: "witness.bootstrap.test/v1",
        witnessSeedByte: 0xa5,
      });
      await ensureActiveTransparencyLogFromEnv(isolatedDb, env);
      const signingKey = readTransparencySigningConfigFromEnv(env).get(logId);
      if (!signingKey) throw new Error("expected signingKey");
      const witnessPolicy = {
        logId,
        maxColludingFaults: 0,
        requestTimeoutMs: 5_000,
        requiredWitnesses: 1,
        witnesses: [witness.target],
      };

      await expect(
        bootstrapActiveTransparencyLogWitness(isolatedDb, {
          fetchFn: wrapWorkersFetch(
            async () => new Response("down", { status: 503 }),
          ),
          logId,
          signingKey,
          witnessPolicy,
        }),
      ).rejects.toThrow(
        /Failed to witness initial checkpoint.*status='quorum_failed', 0\/1.*witness\.bootstrap\.test\/v1.*HTTP 503/,
      );

      const cosignRequest = (init: RequestInit) => {
        const bodyText = String(init.body ?? "");
        const noteBody = `${bodyText.split("\n\n")[1] ?? ""}\n`;
        return cosignWitnessResponse({
          keyPair: witness.keyPair,
          noteBody,
          timestampUnixSeconds: 1_780_002_000,
          witnessId: witness.target.witnessId,
        });
      };

      const bootstrapped = await bootstrapActiveTransparencyLogWitness(
        isolatedDb,
        {
          fetchFn: wrapWorkersFetch(async (_url, init) => cosignRequest(init)),
          logId,
          now: new Date(1_780_002_000 * 1000),
          signingKey,
          witnessPolicy,
        },
      );
      expect(bootstrapped).toEqual({
        logId,
        status: "witnessed",
        witnessedTreeSize: 0,
      });

      const idempotent = await bootstrapActiveTransparencyLogWitness(
        isolatedDb,
        { logId, signingKey, witnessPolicy },
      );
      expect(idempotent).toEqual({
        logId,
        status: "already_witnessed",
        witnessedTreeSize: 0,
      });

      // Reset witnessed state, then simulate a concurrent cron persisting a
      // newer witnessedAt mid-flight so the bootstrap CAS returns `superseded`.
      const cronWitnessedAt = new Date(1_780_002_060 * 1000);
      await isolatedDb
        .update(transparencyLogs)
        .set({
          witnessedAt: null,
          witnessedCheckpoint: null,
          witnessedTreeSize: 0,
        })
        .where(eq(transparencyLogs.logId, logId));
      const raced = await bootstrapActiveTransparencyLogWitness(isolatedDb, {
        fetchFn: wrapWorkersFetch(async (_url, init) => {
          await isolatedDb
            .update(transparencyLogs)
            .set({
              witnessedAt: cronWitnessedAt,
              witnessedCheckpoint: {
                c2spNoteSignature: null,
                issuedAt: "2026-05-29T00:01:00.000Z",
                logId,
                logKeyFingerprint: "f".repeat(64),
                logRoot: RFC6962_EMPTY_TREE_HASH,
                mapRoot: null,
                signature: "sig",
                treeSize: 0,
                version: 1,
                witnessCosignatures: [],
              },
              witnessedTreeSize: 0,
            })
            .where(eq(transparencyLogs.logId, logId));
          return cosignRequest(init);
        }),
        logId,
        now: new Date(1_780_002_000 * 1000),
        signingKey,
        witnessPolicy,
      });
      expect(raced).toEqual({
        logId,
        status: "already_witnessed",
        witnessedTreeSize: 0,
      });
      const [row] = await isolatedDb
        .select({ witnessedAt: transparencyLogs.witnessedAt })
        .from(transparencyLogs)
        .where(eq(transparencyLogs.logId, logId))
        .limit(1);
      expect(row?.witnessedAt?.getTime()).toBe(cronWitnessedAt.getTime());
    });
  });
});
