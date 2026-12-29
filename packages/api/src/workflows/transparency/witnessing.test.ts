import { describe, expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { signTransparencyCheckpoint } from "@tearleads/crypto/transparency";
import type { ApiDiagnosticOperation } from "@tearleads/diagnostics/server";
import { sequenceAndSignTransparencyLog } from "./checkpointSigner";
import type { TransparencyLogWitnessPolicyConfig } from "./config";
import { enqueuePendingTransparencyLeaves } from "./pendingQueue";
import { runGetTransparencyCheckpointWorkflow } from "./readLog";
import {
  cosignWitnessResponse,
  createTestWitnessTarget,
  loadSignedC2spNoteForTest,
  provisionTestTransparencyLog,
  signTestC2spCosignatureLine,
  testDocManifestChain,
  wrapWorkersFetch,
} from "./sequencerWitness.testFixtures";
import { TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS } from "./witnessClient";
import {
  runTransparencyWitnessSweep,
  witnessTransparencyLogCheckpoint,
} from "./witnessing";

describe("C2SP tlog-witness client and quiet-log refresh", () => {
  test("witnesses a 3-of-4 quorum with 409 text/x.tlog.size retry, quiet-log refresh, and anti-regression", async () => {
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

    const { noteBody, signedCheckpoint, signedNote } =
      await loadSignedC2spNoteForTest(provisioned);

    const rustDirect = await signTransparencyCheckpoint({
      ...(provisioned.signingKey.c2spEd25519Seed
        ? { c2spEd25519Seed: provisioned.signingKey.c2spEd25519Seed }
        : {}),
      issuedAt: signedCheckpoint.issuedAt,
      logId: provisioned.logId,
      logMlDsa87PublicKey: provisioned.signingKey.mlDsa87PublicKey,
      logMlDsa87SecretKey: provisioned.signingKey.mlDsa87SecretKey,
      logRoot: signedCheckpoint.logRoot,
      treeSize: 5,
    });
    expect(signedNote).toBe(rustDirect.c2spSignedNote ?? "");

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

    const mockFetch = wrapWorkersFetch(async (url, init) => {
      const parsedUrl = new URL(url);
      expect(parsedUrl.pathname).toBe("/v1/add-checkpoint");
      const body = String(init.body ?? "");
      const host = parsedUrl.host;
      const prior = requestsByHost.get(host) ?? [];
      prior.push(body);
      requestsByHost.set(host, prior);

      if (host === "w1.example") {
        return cosignWitnessResponse({
          keyPair: w1.keyPair,
          noteBody,
          timestampUnixSeconds: ts1,
          witnessId: w1.target.witnessId,
        });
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
        return cosignWitnessResponse({
          keyPair: w2.keyPair,
          noteBody,
          timestampUnixSeconds: ts1,
          witnessId: w2.target.witnessId,
        });
      }
      if (host === "w3.example") {
        const spoof = signTestC2spCosignatureLine({
          keyPair: w1.keyPair,
          noteBody,
          timestampUnixSeconds: ts1,
          witnessId: w3.target.witnessId,
        });
        const real = signTestC2spCosignatureLine({
          keyPair: w3.keyPair,
          noteBody,
          timestampUnixSeconds: ts1,
          witnessId: w3.target.witnessId,
        });
        return new Response(`${spoof}${real}`, { status: 200 });
      }
      return new Response("unavailable", { status: 503 });
    });

    const firstRound = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: mockFetch,
      logId: provisioned.logId,
      now: t1,
      policy,
    });
    expect(firstRound).toMatchObject({
      quietLogRefresh: false,
      status: "witnessed",
      verifiedCount: 3,
    });
    if (firstRound.status !== "witnessed") {
      throw new Error("expected witnessed firstRound");
    }
    expect(firstRound.witnessFailures).toHaveLength(1);
    expect(requestsByHost.get("w2.example")).toHaveLength(2);

    // Replaying older timestamps (ts1 - 10, still within 300s skew!) on quiet-log
    // refresh MUST NOT overwrite fresher stored cosignatures.
    const tReplay = new Date("2026-12-29T12:03:00.000Z");
    const replayFetch = wrapWorkersFetch(async (url) => {
      const host = new URL(url).host;
      const match = [w1, w2, w3, w4].find((w) =>
        w.target.submissionUrl.includes(host),
      );
      if (!match) return new Response("not found", { status: 404 });
      return cosignWitnessResponse({
        keyPair: match.keyPair,
        noteBody,
        timestampUnixSeconds: ts1 - 10,
        witnessId: match.target.witnessId,
      });
    });
    const replayRound = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: replayFetch,
      logId: provisioned.logId,
      now: tReplay,
      policy,
    });
    expect(replayRound).toMatchObject({
      quietLogRefresh: true,
      status: "quorum_failed",
    });

    // Fresh quiet-log re-cosigning at t2 succeeds and advances witnessedAt + timestamps.
    const t2 = new Date("2026-12-29T12:04:00.000Z");
    const ts2 = Math.floor(t2.getTime() / 1000);
    const quietBodies: string[] = [];
    const quietFetch = wrapWorkersFetch(async (url, init) => {
      const host = new URL(url).host;
      quietBodies.push(String(init.body ?? ""));
      const match = [w1, w2, w3, w4].find((w) =>
        w.target.submissionUrl.includes(host),
      );
      if (!match) return new Response("not found", { status: 404 });
      return cosignWitnessResponse({
        keyPair: match.keyPair,
        noteBody,
        timestampUnixSeconds: ts2,
        witnessId: match.target.witnessId,
      });
    });

    const quietRound = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: quietFetch,
      logId: provisioned.logId,
      now: t2,
      policy,
    });
    expect(quietRound).toMatchObject({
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

  test("refuses relabeled, future, stale, oversize streaming, and ahead-of-log 409 responses", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x62,
      prefix: "wit-refusal",
    });
    await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:00:00.000Z"),
      signingKey: provisioned.signingKey,
    });
    const { noteBody } = await loadSignedC2spNoteForTest(provisioned);

    const w1 = createTestWitnessTarget("w1.refuse/v1", 0x81);
    const w2 = createTestWitnessTarget("w2.refuse/v1", 0x82);
    const w3 = createTestWitnessTarget("w3.refuse/v1", 0x83);
    const w4 = createTestWitnessTarget("w4.refuse/v1", 0x84);
    const w5 = createTestWitnessTarget("w5.refuse/v1", 0x85);
    const w6 = createTestWitnessTarget("w6.refuse/v1", 0x86);
    const policy: TransparencyLogWitnessPolicyConfig = {
      logId: provisioned.logId,
      maxColludingFaults: 1,
      requestTimeoutMs: 5_000,
      requiredWitnesses: 4,
      witnesses: [
        w1.target,
        w2.target,
        w3.target,
        w4.target,
        w5.target,
        w6.target,
      ],
    };

    const now = new Date("2026-12-29T12:05:00.000Z");
    const nowSec = Math.floor(now.getTime() / 1000);
    let w4Calls = 0;
    let streamCancelled = false;
    let streamChunksEmitted = 0;
    const redirectModes: Array<string | undefined> = [];

    const hostileFetch = wrapWorkersFetch(async (url, init) => {
      redirectModes.push(init.redirect);
      const host = new URL(url).host;
      if (host === "w6.refuse") {
        return new Response(null, {
          headers: { location: "https://evil.redirect.example/add-checkpoint" },
          status: 302,
        });
      }
      if (host === "w1.refuse") {
        // Stale timestamp past -MAX_CLOCK_SKEW_SECONDS (301s old).
        return cosignWitnessResponse({
          keyPair: w1.keyPair,
          noteBody,
          timestampUnixSeconds:
            nowSec - TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS - 1,
          witnessId: w1.target.witnessId,
        });
      }
      if (host === "w2.refuse") {
        return cosignWitnessResponse({
          keyPair: w1.keyPair,
          noteBody,
          timestampUnixSeconds: nowSec,
          witnessId: w2.target.witnessId,
        });
      }
      if (host === "w3.refuse") {
        return cosignWitnessResponse({
          keyPair: w3.keyPair,
          noteBody,
          timestampUnixSeconds:
            nowSec + TRANSPARENCY_WITNESS_MAX_CLOCK_SKEW_SECONDS + 1,
          witnessId: w3.target.witnessId,
        });
      }
      if (host === "w5.refuse") {
        const oversizeStream = new ReadableStream<Uint8Array>({
          cancel() {
            streamCancelled = true;
          },
          pull(controller) {
            streamChunksEmitted += 1;
            controller.enqueue(new Uint8Array(8_192).fill(0x41));
          },
        });
        return new Response(oversizeStream, { status: 200 });
      }
      w4Calls += 1;
      return new Response("99\n", {
        headers: { "content-type": "text/x.tlog.size" },
        status: 409,
      });
    });

    const outcome = await witnessTransparencyLogCheckpoint(db, {
      fetchFn: hostileFetch,
      logId: provisioned.logId,
      now,
      policy,
    });
    expect(outcome).toMatchObject({
      quietLogRefresh: false,
      status: "quorum_failed",
      verifiedCount: 0,
    });
    expect(redirectModes.every((mode) => mode === "manual")).toBe(true);
    if (outcome.status !== "quorum_failed") {
      throw new Error("expected quorum_failed outcome");
    }
    expect(outcome.witnessFailures).toHaveLength(6);
    expect(
      outcome.witnessFailures.some(
        (f) => f.witnessId === "w6.refuse/v1" && f.reason.includes("302"),
      ),
    ).toBe(true);
    expect(w4Calls).toBe(1);
    expect(streamCancelled).toBe(true);
    expect(streamChunksEmitted).toBeLessThanOrEqual(4);
  });

  test("sweep reports missing policy and quorum failures while isolating healthy and PQ-only logs", async () => {
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const pqLog = await provisionTestTransparencyLog({
        c2spFillByte: null,
        prefix: "wit-pq-only",
      });
      const missingPolicyLog = await provisionTestTransparencyLog({
        c2spFillByte: 0x63,
        prefix: "wit-missing-policy",
      });
      const healthyLog = await provisionTestTransparencyLog({
        c2spFillByte: 0x64,
        prefix: "wit-healthy-zero",
      });

      const now = new Date("2026-12-29T12:10:00.000Z");
      const nowSec = Math.floor(now.getTime() / 1000);
      for (const item of [pqLog, missingPolicyLog, healthyLog]) {
        await sequenceAndSignTransparencyLog(db, {
          logId: item.logId,
          now,
          signingKey: item.signingKey,
        });
      }
      const healthyNote = await loadSignedC2spNoteForTest(healthyLog);
      const wHealthy = createTestWitnessTarget("w1.healthy/v1", 0x86);
      const reported: ApiDiagnosticOperation[] = [];

      const sweep = await runTransparencyWitnessSweep(db, {
        fetchFn: wrapWorkersFetch(async () =>
          cosignWitnessResponse({
            keyPair: wHealthy.keyPair,
            noteBody: healthyNote.noteBody,
            timestampUnixSeconds: nowSec,
            witnessId: wHealthy.target.witnessId,
          }),
        ),
        logIds: [pqLog.logId, missingPolicyLog.logId, healthyLog.logId],
        now,
        policiesByLogId: new Map([
          [
            healthyLog.logId,
            {
              logId: healthyLog.logId,
              maxColludingFaults: 0,
              requestTimeoutMs: 5_000,
              requiredWitnesses: 1,
              witnesses: [wHealthy.target],
            },
          ],
        ]),
        report: (_err, op) => reported.push(op),
      });

      // First witnessing of empty size-0 healthyLog must NOT count as quietLogRefresh!
      expect(sweep).toEqual({
        failed: 1,
        logsExamined: 3,
        quietLogRefreshes: 0,
        skippedPqOnly: 1,
        witnessedLogs: 1,
      });
      expect(reported).toEqual(["transparency.witness"]);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
