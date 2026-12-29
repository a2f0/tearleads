import { describe, expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { signTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import { reconstructC2spSignedNote } from "./c2spNote";
import { sequenceAndSignTransparencyLog } from "./checkpointSigner";
import type { TransparencyLogWitnessPolicyConfig } from "./config";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import { runGetTransparencyCheckpointWorkflow } from "./readLog";
import {
  createTestWitnessTarget,
  provisionTestTransparencyLog,
  signTestC2spCosignatureLine,
  testDocManifestChain,
} from "./sequencerWitness.testFixtures";
import {
  TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS,
  type WitnessFetchFn,
} from "./witnessClient";
import {
  runTransparencyWitnessSweep,
  witnessTransparencyLogCheckpoint,
} from "./witnessing";

describe("C2SP tlog-witness client and quiet-log refresh", () => {
  test("witnesses a 3-of-4 quorum with 409 text/x.tlog.size retry and quiet-log re-cosigning", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x61,
      prefix: "wit-quorum",
    });
    const orgId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const prefix = `wit-doc-${docId}`;

    await enqueuePendingTransparencyLeaves(db, {
      leaves: testDocManifestChain({
        docId,
        endEpoch: 2,
        labelPrefix: prefix,
        orgId,
      }),
      logId: provisioned.logId,
    });
    await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:00:00.000Z"),
      signingKey: provisioned.signingKey,
    });

    await enqueuePendingTransparencyLeaves(db, {
      leaves: testDocManifestChain({
        docId,
        endEpoch: 5,
        labelPrefix: prefix,
        orgId,
        startEpoch: 3,
      }),
      logId: provisioned.logId,
    });
    await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:01:00.000Z"),
      signingKey: provisioned.signingKey,
    });

    const cpState = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    if (!cpState.signedCheckpoint || !provisioned.c2spLogVkey) {
      throw new Error("expected signed checkpoint and c2spLogVkey");
    }

    const rustDirect = await signTransparencyCheckpoint({
      ...(provisioned.signingKey.c2spEd25519Seed
        ? { c2spEd25519Seed: provisioned.signingKey.c2spEd25519Seed }
        : {}),
      issuedAt: cpState.signedCheckpoint.issuedAt,
      logId: provisioned.logId,
      logMlDsa87PublicKey: provisioned.signingKey.mlDsa87PublicKey,
      logMlDsa87SecretKey: provisioned.signingKey.mlDsa87SecretKey,
      logRoot: cpState.signedCheckpoint.logRoot,
      treeSize: 5,
    });
    const reconstructed = reconstructC2spSignedNote(
      cpState.signedCheckpoint,
      provisioned.c2spLogVkey,
    );
    expect(reconstructed.signedNote).toBe(rustDirect.c2spSignedNote ?? "");

    const w1 = createTestWitnessTarget("w1.example/v1", 0x71);
    const w2 = createTestWitnessTarget("w2.example/v1", 0x72);
    const w3 = createTestWitnessTarget("w3.example/v1", 0x73);
    const w4 = createTestWitnessTarget("w4.example/v1", 0x74);
    const policy: TransparencyLogWitnessPolicyConfig = {
      logId: provisioned.logId,
      maxColludingFaults: 1,
      requestTimeoutMs: 5_000,
      requiredWitnesses: 3,
      witnesses: [w1.target, w2.target, w3.target, w4.target],
    };

    const requestsByHost = new Map<string, string[]>();
    const t1 = new Date("2026-12-29T12:02:00.000Z");
    const ts1 = Math.floor(t1.getTime() / 1000);

    const mockFetch: WitnessFetchFn = async (url, init) => {
      const parsedUrl = new URL(url);
      expect(parsedUrl.pathname).toBe("/v1/add-checkpoint");
      const body = String(init.body ?? "");
      const host = parsedUrl.host;
      const prior = requestsByHost.get(host) ?? [];
      prior.push(body);
      requestsByHost.set(host, prior);

      if (host === "w1.example") {
        return new Response(
          signTestC2spCosignatureLine({
            keyPair: w1.keyPair,
            noteBody: reconstructed.noteBody,
            timestampUnixSeconds: ts1,
            witnessId: w1.target.witnessId,
          }),
          { status: 200 },
        );
      }
      if (host === "w2.example") {
        if (prior.length === 1) {
          return new Response("2\n", {
            headers: { "content-type": "text/x.tlog.size" },
            status: 409,
          });
        }
        const headerLines = (body.split("\n\n")[0] ?? "").split("\n");
        expect(headerLines[0]).toBe("old 2");
        expect(headerLines.length).toBeGreaterThan(1);
        return new Response(
          signTestC2spCosignatureLine({
            keyPair: w2.keyPair,
            noteBody: reconstructed.noteBody,
            timestampUnixSeconds: ts1,
            witnessId: w2.target.witnessId,
          }),
          { status: 200 },
        );
      }
      if (host === "w3.example") {
        const spoof = signTestC2spCosignatureLine({
          keyPair: w1.keyPair,
          noteBody: reconstructed.noteBody,
          timestampUnixSeconds: ts1,
          witnessId: w3.target.witnessId,
        });
        const real = signTestC2spCosignatureLine({
          keyPair: w3.keyPair,
          noteBody: reconstructed.noteBody,
          timestampUnixSeconds: ts1,
          witnessId: w3.target.witnessId,
        });
        return new Response(`${spoof}${real}`, { status: 200 });
      }
      return new Response("unavailable", { status: 503 });
    };

    const firstRound = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: mockFetch,
      logId: provisioned.logId,
      now: t1,
      policy,
    });
    expect(firstRound).toMatchObject({
      advanced: true,
      quietLogRefresh: false,
      status: "witnessed",
      verifiedCount: 3,
    });
    expect(firstRound.witnessFailures).toHaveLength(1);
    expect(requestsByHost.get("w2.example")).toHaveLength(2);

    const afterFirst = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    expect(afterFirst.witnessedTreeSize).toBe(5);
    expect(afterFirst.witnessedAt).toBe(t1.toISOString());
    expect(
      afterFirst.witnessedCheckpoint?.witnessCosignatures.map(
        (cosig) => cosig.witnessId,
      ),
    ).toEqual(["w1.example/v1", "w2.example/v1", "w3.example/v1"]);

    const t2 = new Date("2026-12-29T12:04:00.000Z");
    const ts2 = Math.floor(t2.getTime() / 1000);
    const quietBodies: string[] = [];
    const quietFetch: WitnessFetchFn = async (url, init) => {
      const host = new URL(url).host;
      quietBodies.push(String(init.body ?? ""));
      const match = [w1, w2, w3, w4].find((w) =>
        w.target.submissionUrl.includes(host),
      );
      if (!match) return new Response("not found", { status: 404 });
      return new Response(
        signTestC2spCosignatureLine({
          keyPair: match.keyPair,
          noteBody: reconstructed.noteBody,
          timestampUnixSeconds: ts2,
          witnessId: match.target.witnessId,
        }),
        { status: 200 },
      );
    };

    const quietRound = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: quietFetch,
      logId: provisioned.logId,
      now: t2,
      policy,
    });
    expect(quietRound).toMatchObject({
      advanced: true,
      quietLogRefresh: true,
      status: "witnessed",
      verifiedCount: 4,
    });
    expect(quietBodies.every((body) => body.startsWith("old 5\n\n"))).toBe(
      true,
    );

    const afterQuiet = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    expect(afterQuiet.witnessedAt).toBe(t2.toISOString());
    expect(
      afterQuiet.witnessedCheckpoint?.witnessCosignatures.every(
        (cosig) => cosig.timestampUnixSeconds === ts2,
      ),
    ).toBe(true);
  });

  test("refuses relabeled witness cosignatures, future timestamps, and ahead-of-log 409 responses", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x62,
      prefix: "wit-refusal",
    });
    await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:00:00.000Z"),
      signingKey: provisioned.signingKey,
    });
    const cp = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    if (!cp.signedCheckpoint || !provisioned.c2spLogVkey) {
      throw new Error("expected signed checkpoint");
    }
    const { noteBody } = reconstructC2spSignedNote(
      cp.signedCheckpoint,
      provisioned.c2spLogVkey,
    );

    const w1 = createTestWitnessTarget("w1.refuse/v1", 0x81);
    const w2 = createTestWitnessTarget("w2.refuse/v1", 0x82);
    const w3 = createTestWitnessTarget("w3.refuse/v1", 0x83);
    const w4 = createTestWitnessTarget("w4.refuse/v1", 0x84);
    const policy: TransparencyLogWitnessPolicyConfig = {
      logId: provisioned.logId,
      maxColludingFaults: 1,
      requestTimeoutMs: 5_000,
      requiredWitnesses: 3,
      witnesses: [w1.target, w2.target, w3.target, w4.target],
    };

    const now = new Date("2026-12-29T12:05:00.000Z");
    const nowSec = Math.floor(now.getTime() / 1000);
    let w4Calls = 0;

    const hostileFetch: WitnessFetchFn = async (url) => {
      const host = new URL(url).host;
      if (host === "w1.refuse") {
        return new Response(
          signTestC2spCosignatureLine({
            keyPair: w1.keyPair,
            noteBody,
            timestampUnixSeconds: nowSec,
            witnessId: w1.target.witnessId,
          }),
          { status: 200 },
        );
      }
      if (host === "w2.refuse") {
        return new Response(
          signTestC2spCosignatureLine({
            keyPair: w1.keyPair,
            noteBody,
            timestampUnixSeconds: nowSec,
            witnessId: w2.target.witnessId,
          }),
          { status: 200 },
        );
      }
      if (host === "w3.refuse") {
        return new Response(
          signTestC2spCosignatureLine({
            keyPair: w3.keyPair,
            noteBody,
            timestampUnixSeconds:
              nowSec + TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS + 1,
            witnessId: w3.target.witnessId,
          }),
          { status: 200 },
        );
      }
      w4Calls += 1;
      return new Response("99\n", {
        headers: { "content-type": "text/x.tlog.size" },
        status: 409,
      });
    };

    const outcome = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: hostileFetch,
      logId: provisioned.logId,
      now,
      policy,
    });
    expect(outcome).toMatchObject({
      quorumMet: false,
      status: "quorum_failed",
      verifiedCount: 1,
    });
    expect(outcome.witnessFailures).toHaveLength(3);
    expect(w4Calls).toBe(1);

    const after = await runGetTransparencyCheckpointWorkflow(
      db,
      provisioned.logId,
    );
    expect(after.witnessedCheckpoint).toBeNull();
    expect(after.witnessedAt).toBeNull();
  });

  test("PQ-only logs without c2spLogVkey are skipped by C2SP witness sweep", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const pqLog = await provisionTestTransparencyLog({
        c2spFillByte: null,
        prefix: "wit-pq-only",
      });
      await sequenceAndSignTransparencyLog(db, {
        logId: pqLog.logId,
        signingKey: pqLog.signingKey,
      });

      const sweep = await runTransparencyWitnessSweep(db, {
        logIds: [pqLog.logId],
        policiesByLogId: new Map(),
      });
      expect(sweep).toEqual({
        failed: 0,
        logsExamined: 1,
        quietLogRefreshes: 0,
        skippedPqOnly: 1,
        witnessedLogs: 0,
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});
