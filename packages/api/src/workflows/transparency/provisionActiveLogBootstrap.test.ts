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

      // Reset witnessed state, then simulate a concurrent cron winning mid-flight
      // (both equal-size `superseded` and larger-tree HTTP 409 `quorum_failed`).
      const [initialRow] = await isolatedDb
        .select({ signedCheckpoint: transparencyLogs.signedCheckpoint })
        .from(transparencyLogs)
        .where(eq(transparencyLogs.logId, logId));
      const cronWitnessedAt = new Date(1_780_002_060 * 1000);
      const runConcurrentCronRace = async (
        cronTreeSize: number,
        respond: (init: RequestInit) => Response,
      ) => {
        await isolatedDb
          .update(transparencyLogs)
          .set({
            sequencedTreeSize: 0,
            signedCheckpoint: initialRow?.signedCheckpoint ?? null,
            signedTreeSize: 0,
            witnessedAt: null,
            witnessedCheckpoint: null,
            witnessedTreeSize: 0,
          })
          .where(eq(transparencyLogs.logId, logId));
        return bootstrapActiveTransparencyLogWitness(isolatedDb, {
          fetchFn: wrapWorkersFetch(async (_url, init) => {
            const simulatedCheckpoint = {
              c2spNoteSignature: null,
              issuedAt: "2026-05-29T00:01:00.000Z",
              logId,
              logKeyFingerprint: "f".repeat(64),
              logRoot: RFC6962_EMPTY_TREE_HASH,
              mapRoot: null,
              signature: "sig",
              treeSize: cronTreeSize,
              version: 1,
              witnessCosignatures: [],
            } as const;
            await isolatedDb
              .update(transparencyLogs)
              .set({
                sequencedTreeSize: cronTreeSize,
                signedCheckpoint: simulatedCheckpoint,
                signedTreeSize: cronTreeSize,
                witnessedAt: cronWitnessedAt,
                witnessedCheckpoint: simulatedCheckpoint,
                witnessedTreeSize: cronTreeSize,
              })
              .where(eq(transparencyLogs.logId, logId));
            return respond(init);
          }),
          logId,
          now: new Date(1_780_002_000 * 1000),
          signingKey,
          witnessPolicy,
        });
      };

      expect(await runConcurrentCronRace(0, cosignRequest)).toEqual({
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

      expect(
        await runConcurrentCronRace(
          2,
          () =>
            new Response("2\n", {
              headers: { "content-type": "text/x.tlog.size" },
              status: 409,
            }),
        ),
      ).toEqual({
        logId,
        status: "already_witnessed",
        witnessedTreeSize: 2,
      });
    });
  });
});
