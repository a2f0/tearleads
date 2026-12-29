import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { transparencyLogs } from "@tearleads/api-shared/schema";
import type { UserIdentityResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { buildRegistrationRequest } from "../../../test/helpers/auth/registrationFixtures";
import { authenticateKey } from "../../../test/helpers/auth/sessionAuthFixtures";
import {
  createWitnessedTransparencyRouteApp,
  transparencyAuthHeaders,
  verifyProofEnvelopeInRust,
} from "../../../test/helpers/transparencyProofFixtures";
import { createRouteApp } from "../../routeApp";
import { getDefaultApiServiceRuntime } from "../../services/runtime";
import { sequenceAndSignTransparencyLog } from "../../workflows/transparency/checkpointSigner";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import { enqueuePendingTransparencyLeaves } from "../../workflows/transparency/pendingQueue";
import { buildTransparencyProofEnvelope } from "../../workflows/transparency/proofEnvelope";
import {
  createTestWitnessTarget,
  type ProvisionedTestTransparencyLog,
  provisionTestTransparencyLog,
  testDocManifestChain,
  witnessCurrentFrontierForTest,
} from "../../workflows/transparency/sequencerWitness.testFixtures";

async function registerUser(app: ReturnType<typeof createRouteApp>) {
  const reg = await buildRegistrationRequest();
  const res = await app.request("/auth/register", {
    body: JSON.stringify(reg.body),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return reg;
}

async function requestUserIdentity(
  app: ReturnType<typeof createRouteApp>,
  userId: string,
  token: string,
  knownCheckpoints?: Record<string, unknown>,
) {
  return app.request(`/auth/user-identity/${userId}`, {
    headers: transparencyAuthHeaders(token, knownCheckpoints),
    method: "GET",
  });
}

async function enqueueAndSign(
  provisioned: ProvisionedTestTransparencyLog,
  leaves: Parameters<typeof enqueuePendingTransparencyLeaves>[1]["leaves"],
  isoNow: string,
) {
  await enqueuePendingTransparencyLeaves(db, {
    leaves,
    logId: provisioned.logId,
  });
  await sequenceAndSignTransparencyLog(db, {
    logId: provisioned.logId,
    now: new Date(isoNow),
    signingKey: provisioned.signingKey,
  });
}

describe("Gate 3 transparencyProof envelope builder and identity proof serving", () => {
  test("serves read-your-writes auto-drained proofs and consistency proofs on GET /auth/user-identity/:userId verified by Rust core", async () => {
    const { app, provisioned, witness } =
      await createWitnessedTransparencyRouteApp("proof-env", 0x62);

    // 1. Register user A (enqueues leaves without manual sequencer call).
    const regA = await registerUser(app);
    const tokenA = await authenticateKey(regA);

    // Malformed X-Tearleads-Known-Checkpoints header fails closed with 400.
    const badHeaderRes = await requestUserIdentity(
      app,
      regA.body.userId,
      tokenA,
      { [provisioned.logId]: { seenTreeSize: 2, witnessedTreeSize: 5 } },
    );
    expect(badHeaderRes.status).toBe(400);

    // Cold-start identity read auto-drains pending leaves and returns a valid
    // proof bundle (currentSize > 0, witnessedSize == 0, empty consistency proofs).
    const coldRes = await requestUserIdentity(app, regA.body.userId, tokenA);
    expect(coldRes.status, await coldRes.clone().text()).toBe(200);
    const coldBody = (await coldRes.json()) as UserIdentityResponse;
    const coldBundle = await verifyProofEnvelopeInRust({
      envelope: coldBody.transparencyProof,
      minInclusions: 1,
      provisioned,
      witness,
    });
    expect(coldBundle.currentCheckpoint.treeSize).toBeGreaterThanOrEqual(5);
    expect(coldBundle.witnessedCheckpoint.treeSize).toBe(0);
    expect(coldBundle.witnessConsistencyProof).toEqual([]);
    expect(coldBundle.clientConsistencyProof).toEqual([]);
    expect(coldBundle.clientWitnessConsistencyProof).toEqual([]);
    expect(coldBundle.inclusions).toHaveLength(1);

    // 2. Witness size S1, register user B, witness size S2, then register user C
    // (leaving C in the unwitnessed suffix above S2).
    const s1Size = coldBundle.currentCheckpoint.treeSize;
    const s1Root = coldBundle.currentCheckpoint.logRoot;
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T12:02:00.000Z"),
    );

    await registerUser(app);
    await sequenceAndSignTransparencyLog(db, {
      logId: provisioned.logId,
      now: new Date("2026-12-29T12:03:00.000Z"),
      signingKey: provisioned.signingKey,
    });
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T12:04:00.000Z"),
    );

    const regC = await registerUser(app);

    // Client pinned at (seen = s1Size, witnessed = s1Size) requests user C's
    // identity -> auto-drains C, returns non-empty witnessConsistencyProof,
    // clientConsistencyProof, and clientWitnessConsistencyProof, all verified in Rust!
    const pinnedRes = await requestUserIdentity(app, regC.body.userId, tokenA, {
      [provisioned.logId]: {
        seenTreeSize: s1Size,
        witnessedTreeSize: s1Size,
      },
    });
    expect(pinnedRes.status, await pinnedRes.clone().text()).toBe(200);
    const pinnedBody = (await pinnedRes.json()) as UserIdentityResponse;
    const pinnedBundle = await verifyProofEnvelopeInRust({
      envelope: pinnedBody.transparencyProof,
      minInclusions: 1,
      pinnedSeen: { root: s1Root, size: s1Size },
      pinnedWitnessed: { root: s1Root, size: s1Size },
      provisioned,
      witness,
    });
    expect(pinnedBundle.witnessedCheckpoint.treeSize).toBeGreaterThan(s1Size);
    expect(pinnedBundle.currentCheckpoint.treeSize).toBeGreaterThan(
      pinnedBundle.witnessedCheckpoint.treeSize,
    );
    expect(pinnedBundle.witnessConsistencyProof.length).toBeGreaterThan(0);
    expect(pinnedBundle.clientConsistencyProof.length).toBeGreaterThan(0);
    expect(pinnedBundle.clientWitnessConsistencyProof.length).toBeGreaterThan(
      0,
    );

    // Client claiming a future treeSize above the server frontier gets empty
    // consistency proofs rather than a 500 (so client-side rollback detection fires).
    const aheadRes = await requestUserIdentity(app, regC.body.userId, tokenA, {
      [provisioned.logId]: {
        seenTreeSize: 9_999,
        witnessedTreeSize: 9_999,
      },
    });
    expect(aheadRes.status).toBe(200);
    const aheadBody = (await aheadRes.json()) as UserIdentityResponse;
    expect(
      aheadBody.transparencyProof?.logs[0]?.clientConsistencyProof,
    ).toEqual([]);
    expect(
      aheadBody.transparencyProof?.logs[0]?.clientWitnessConsistencyProof,
    ).toEqual([]);

    // Misconfigured/missing active log fails closed with 503 (never 404, which
    // clients reserve for an unknown user).
    const badLogApp = createRouteApp({
      runtime: {
        ...getDefaultApiServiceRuntime(),
        transparencyLogId: "transparency.tearleads.com/v1/test/nonexistent",
      },
    });
    const badLogRes = await requestUserIdentity(
      badLogApp,
      regA.body.userId,
      tokenA,
    );
    expect(badLogRes.status).toBe(503);
  });

  test("refuses missing leaves with 409 and emits genesis-anchor consistency proofs for unpinned clients on non-greenfield logs", async () => {
    const provisioned = await provisionTestTransparencyLog({
      c2spFillByte: 0x64,
      prefix: "proof-gen",
    });
    const witness = createTestWitnessTarget("w-gen.example/v1", 0x75);
    const orgId = crypto.randomUUID();
    const docId = crypto.randomUUID();
    const leaves = testDocManifestChain({
      docId,
      endEpoch: 4,
      labelPrefix: `gen-${docId}`,
      orgId,
    });
    const [leaf0, leaf1, leaf2, leaf3] = leaves;
    if (!leaf0 || !leaf1 || !leaf2 || !leaf3) {
      throw new Error("expected 4 manifest leaves");
    }
    await enqueueAndSign(
      provisioned,
      [leaf0, leaf1],
      "2026-12-29T12:10:00.000Z",
    );
    const [atTwo] = await db
      .select({
        sequencedLogRoot: transparencyLogs.sequencedLogRoot,
        sequencedTreeSize: transparencyLogs.sequencedTreeSize,
      })
      .from(transparencyLogs)
      .where(eq(transparencyLogs.logId, provisioned.logId));
    if (!atTwo) {
      throw new Error("expected log at size 2");
    }

    // Mark size 2 as the log's non-greenfield genesis snapshot, then grow to 4
    // (witnessed at 3).
    await db
      .update(transparencyLogs)
      .set({
        genesisLogRoot: atTwo.sequencedLogRoot,
        genesisTreeSize: 2,
        sourceCheckpoint: {
          breakGlassDr: false,
          sourceLogId: "transparency.tearleads.com/v1/test/prev",
          sourceLogRoot: "e".repeat(64),
          sourceTreeSize: 2,
        },
      })
      .where(eq(transparencyLogs.logId, provisioned.logId));

    await enqueueAndSign(provisioned, [leaf2], "2026-12-29T12:11:00.000Z");
    await witnessCurrentFrontierForTest(
      provisioned,
      witness,
      new Date("2026-12-29T12:12:00.000Z"),
    );

    await enqueueAndSign(provisioned, [leaf3], "2026-12-29T12:13:00.000Z");

    // Missing / unlogged leaf fails closed with 409.
    await expect(
      buildTransparencyProofEnvelope({
        db,
        logId: provisioned.logId,
        requiredLeafHashes: ["0".repeat(64)],
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Unpinned client on non-greenfield log (genesisTreeSize = 2) receives valid
    // RFC 9162 consistency proofs from genesis (2 -> 4 and 2 -> 3).
    const leafHash4 = (await prepareCanonicalTransparencyLeaf(leaf3)).leafHash;
    const env = await buildTransparencyProofEnvelope({
      db,
      knownCheckpoints: {
        [provisioned.logId]: { seenTreeSize: 0, witnessedTreeSize: 0 },
      },
      logId: provisioned.logId,
      requiredLeafHashes: [leafHash4],
    });
    const bundle = await verifyProofEnvelopeInRust({
      envelope: env,
      minInclusions: 1,
      pinnedSeen: { root: atTwo.sequencedLogRoot, size: 2 },
      pinnedWitnessed: { root: atTwo.sequencedLogRoot, size: 2 },
      provisioned,
      witness,
    });
    expect(bundle.currentCheckpoint.treeSize).toBe(4);
    expect(bundle.witnessedCheckpoint.treeSize).toBe(3);
    expect(bundle.clientConsistencyProof.length).toBeGreaterThan(0);
    expect(bundle.clientWitnessConsistencyProof.length).toBeGreaterThan(0);
  });
});
