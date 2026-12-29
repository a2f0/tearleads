import { describe, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  transparencyLogs,
  transparencyLogTiles,
} from "@tearleads/api-shared/schema";
import {
  TransparencyConsistencyProofResponseSchema,
  TransparencyInclusionProofResponseSchema,
  TransparencyLogCheckpointResponseSchema,
  TransparencyTileResponseSchema,
} from "@tearleads/validators/response";
import { routeApp } from "../../routeApp";
import { RFC6962_EMPTY_TREE_HASH } from "../../workflows/transparency/tileEngine";
import {
  buildAllHeight8Tiles,
  referenceRfc6962Root,
  rfc6962TestLeafHash,
  verifyRfc6962ConsistencyProof,
  verifyRfc6962InclusionProof,
} from "../../workflows/transparency/tileEngine.testFixtures";
import {
  encodedTransparencyLogPath,
  makeSignedTestCheckpoint,
  TRANSPARENCY_TEST_ISSUED_AT,
  TRANSPARENCY_TEST_LOG_KEY_FP,
} from "./transparencyRoute.testFixtures";

describe("transparency log public proof routes", () => {
  test("serves checkpoints, signed-bounded tiles, and verified inclusion/consistency proofs across tile levels", async () => {
    const activeLogId = `transparency.tearleads.com/v1/test/active-${crypto.randomUUID()}`;
    const draftLogId = `transparency.tearleads.com/v1/test/draft-${crypto.randomUUID()}`;
    const abortedLogId = `transparency.tearleads.com/v1/test/aborted-${crypto.randomUUID()}`;

    const sequencedSize = 262;
    const signedSize = 260;
    const witnessedSize = 256;
    const ownerUserId = crypto.randomUUID();
    const leafHashes = Array.from({ length: sequencedSize }, (_, index) =>
      rfc6962TestLeafHash(`${activeLogId}:leaf:${index}`),
    );
    const sequencedRoot = referenceRfc6962Root(leafHashes);
    const signedRoot = referenceRfc6962Root(leafHashes.slice(0, signedSize));
    const witnessedRoot = referenceRfc6962Root(
      leafHashes.slice(0, witnessedSize),
    );
    const tiles = buildAllHeight8Tiles(leafHashes);

    await db.insert(transparencyLogs).values([
      {
        c2spLogVkey: `${activeLogId}+deadbeef+AAAA`,
        genesisLogRoot: RFC6962_EMPTY_TREE_HASH,
        genesisTreeSize: 0,
        logId: activeLogId,
        logKeyFingerprint: TRANSPARENCY_TEST_LOG_KEY_FP,
        sequencedLogRoot: sequencedRoot,
        sequencedTreeSize: sequencedSize,
        signedCheckpoint: makeSignedTestCheckpoint(
          activeLogId,
          signedSize,
          signedRoot,
        ),
        signedTreeSize: signedSize,
        status: "active",
        witnessedAt: new Date(TRANSPARENCY_TEST_ISSUED_AT),
        witnessedCheckpoint: makeSignedTestCheckpoint(
          activeLogId,
          witnessedSize,
          witnessedRoot,
        ),
        witnessedTreeSize: witnessedSize,
      },
      {
        genesisLogRoot: RFC6962_EMPTY_TREE_HASH,
        genesisTreeSize: 0,
        logId: draftLogId,
        logKeyFingerprint: TRANSPARENCY_TEST_LOG_KEY_FP,
        sequencedLogRoot: RFC6962_EMPTY_TREE_HASH,
        sequencedTreeSize: 0,
        signedTreeSize: 0,
        status: "draft",
        witnessedTreeSize: 0,
      },
      {
        genesisLogRoot: RFC6962_EMPTY_TREE_HASH,
        genesisTreeSize: 0,
        logId: abortedLogId,
        logKeyFingerprint: TRANSPARENCY_TEST_LOG_KEY_FP,
        sequencedLogRoot: RFC6962_EMPTY_TREE_HASH,
        sequencedTreeSize: 0,
        signedTreeSize: 0,
        status: "aborted",
        witnessedTreeSize: 0,
      },
    ]);

    await db.insert(transparencyLogTiles).values(
      [...tiles.values()].map((tile) => ({
        hashesHex: tile.hashesHex,
        logId: activeLogId,
        tileIndex: tile.tileIndex,
        tileLevel: tile.tileLevel,
        tileWidth: tile.tileWidth,
      })),
    );

    await db.insert(transparencyLogEntries).values(
      leafHashes.map((leafHash, leafIndex) => ({
        canonicalLeafJson: JSON.stringify({ leafIndex, version: 1 }),
        isTerminal: leafIndex === 0,
        leafHash,
        leafIndex,
        leafKind:
          leafIndex === 0
            ? ("root_identity_pop" as const)
            : ("user_device_state_head" as const),
        lineageHash: leafHash,
        logId: activeLogId,
        objectKey:
          leafIndex === 0
            ? `user:${ownerUserId}`
            : `device-chain:${ownerUserId}`,
        organizationId: null,
        prevHash: leafIndex <= 1 ? null : (leafHashes[leafIndex - 1] ?? null),
        userId: ownerUserId,
      })),
    );

    const checkpointRes = await routeApp.request(
      encodedTransparencyLogPath(activeLogId, "/checkpoint"),
    );
    expect(checkpointRes.status).toBe(200);
    const checkpointBody = TransparencyLogCheckpointResponseSchema.parse(
      await checkpointRes.json(),
    );
    expect(checkpointBody.signedTreeSize).toBe(signedSize);
    expect(checkpointBody.sequencedTreeSize).toBe(sequencedSize);
    expect(checkpointBody.witnessedTreeSize).toBe(witnessedSize);

    for (const hiddenId of [
      draftLogId,
      abortedLogId,
      "transparency.tearleads.com/v1/missing",
    ]) {
      const res = await routeApp.request(
        encodedTransparencyLogPath(hiddenId, "/checkpoint"),
      );
      expect(res.status).toBe(404);
    }

    // Tile (0, 1) has 6 sequenced leaves on disk (256..261), but only 4
    // (256..259) are signed; the route must clamp to width 4.
    const partialTileRes = await routeApp.request(
      encodedTransparencyLogPath(activeLogId, "/tiles/0/1"),
    );
    expect(partialTileRes.status).toBe(200);
    const partialTile = TransparencyTileResponseSchema.parse(
      await partialTileRes.json(),
    );
    expect(partialTile.tileWidth).toBe(4);
    expect(partialTile.hashesHex).toBe(leafHashes.slice(256, 260).join(""));

    const sliceRes = await routeApp.request(
      encodedTransparencyLogPath(activeLogId, "/tiles/0/1?width=2"),
    );
    expect(sliceRes.status).toBe(200);
    const sliceTile = TransparencyTileResponseSchema.parse(
      await sliceRes.json(),
    );
    expect(sliceTile.tileWidth).toBe(2);
    expect(sliceTile.hashesHex).toBe(leafHashes.slice(256, 258).join(""));

    expect(
      (
        await routeApp.request(
          encodedTransparencyLogPath(activeLogId, "/tiles/0/1?width=5"),
        )
      ).status,
    ).toBe(404);

    const level1Res = await routeApp.request(
      encodedTransparencyLogPath(activeLogId, "/tiles/1/0"),
    );
    expect(level1Res.status).toBe(200);
    const level1Tile = TransparencyTileResponseSchema.parse(
      await level1Res.json(),
    );
    expect(level1Tile.tileWidth).toBe(1);
    expect(level1Tile.hashesHex).toBe(witnessedRoot);

    const targetIndex = 259;
    const targetHash = leafHashes[targetIndex] ?? "";
    for (const query of [
      `?treeSize=${signedSize}&leafIndex=${targetIndex}`,
      `?treeSize=${signedSize}&leafHash=${targetHash}`,
    ]) {
      const proofRes = await routeApp.request(
        encodedTransparencyLogPath(activeLogId, `/proofs/inclusion${query}`),
      );
      expect(proofRes.status).toBe(200);
      const proof = TransparencyInclusionProofResponseSchema.parse(
        await proofRes.json(),
      );
      expect(proof.leafIndex).toBe(targetIndex);
      expect(proof.leafHash).toBe(targetHash);
      expect(
        verifyRfc6962InclusionProof({
          auditPath: proof.auditPath,
          expectedRoot: signedRoot,
          leafHash: proof.leafHash,
          leafIndex: proof.leafIndex,
          treeSize: proof.treeSize,
        }),
      ).toBe(true);
    }

    expect(
      (
        await routeApp.request(
          encodedTransparencyLogPath(
            activeLogId,
            `/proofs/inclusion?treeSize=${signedSize}&leafHash=${leafHashes[260]}`,
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await routeApp.request(
          encodedTransparencyLogPath(
            activeLogId,
            `/proofs/inclusion?treeSize=${sequencedSize}&leafIndex=0`,
          ),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await routeApp.request(
          encodedTransparencyLogPath(
            activeLogId,
            `/proofs/inclusion?treeSize=${signedSize}&leafIndex=0&leafHash=${leafHashes[0]}`,
          ),
        )
      ).status,
    ).toBe(400);

    const consistencyRes = await routeApp.request(
      encodedTransparencyLogPath(
        activeLogId,
        `/proofs/consistency?first=${witnessedSize}&second=${signedSize}`,
      ),
    );
    expect(consistencyRes.status).toBe(200);
    const consistency = TransparencyConsistencyProofResponseSchema.parse(
      await consistencyRes.json(),
    );
    expect(
      verifyRfc6962ConsistencyProof({
        firstRoot: witnessedRoot,
        firstTreeSize: witnessedSize,
        nodeHashes: consistency.nodeHashes,
        secondRoot: signedRoot,
        secondTreeSize: signedSize,
      }),
    ).toBe(true);

    expect(
      (
        await routeApp.request(
          encodedTransparencyLogPath(
            activeLogId,
            "/proofs/consistency?first=10&second=5",
          ),
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await routeApp.request(
          encodedTransparencyLogPath(
            activeLogId,
            `/proofs/consistency?first=1&second=${sequencedSize}`,
          ),
        )
      ).status,
    ).toBe(404);
  });
});
