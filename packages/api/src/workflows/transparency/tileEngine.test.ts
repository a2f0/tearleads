import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  buildConsistencyProofFromTiles,
  buildInclusionProofFromTiles,
  committedTileWidth,
  RFC6962_EMPTY_TREE_HASH,
  requiredTilesForConsistencyProof,
  requiredTilesForInclusionProof,
  rfc6962NodeHashHex,
  type StoredTransparencyTile,
  sliceTileHashesHex,
} from "./tileEngine";
import {
  buildAllHeight8Tiles,
  expectValidTileConsistencyProof,
  expectValidTileInclusionProof,
  RUST_RFC6962_KAT_ROOTS,
  referenceRfc6962Root,
  rfc6962TestLeafHash,
  selectTileSubset,
  verifyRfc6962ConsistencyProof,
  verifyRfc6962InclusionProof,
} from "./tileEngine.testFixtures";

type LeanSubtreeSpan = readonly [number, number];

interface LeanConsistencyVector {
  readonly expect: string;
  readonly label: string;
  readonly nodes: readonly LeanSubtreeSpan[];
  readonly previousTreeSize: number;
  readonly treeSize: number;
}

interface LeanInclusionVector {
  readonly auditPath: readonly LeanSubtreeSpan[];
  readonly expect: string;
  readonly label: string;
  readonly leafIndex: number;
  readonly treeSize: number;
}

interface LeanTransparencyVectorFile {
  readonly bounds: { readonly leafCount: number };
  readonly consistency: readonly LeanConsistencyVector[];
  readonly inclusion: readonly LeanInclusionVector[];
}

const LEAN_VECTORS_PATH = resolve(
  import.meta.dir,
  "../../../../../formal/lean/vectors/transparency.json",
);

describe("RFC 6962 height-8 tile proof engine", () => {
  test("matches pinned Rust tearleads-core RFC 6962 KAT roots independently", () => {
    const leaves = Array.from({ length: 9 }, (_, i) =>
      rfc6962TestLeafHash(`rfc6962-kat-leaf-${i}`),
    );
    const allTiles = buildAllHeight8Tiles(leaves);

    expect(RFC6962_EMPTY_TREE_HASH).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    for (const [size, expectedRoot] of RUST_RFC6962_KAT_ROOTS) {
      expect(referenceRfc6962Root(leaves.slice(0, size))).toBe(expectedRoot);
      for (let leafIndex = 0; leafIndex < size; leafIndex += 1) {
        expectValidTileInclusionProof(allTiles, {
          expectedRoot,
          leafHash: leaves[leafIndex] ?? "",
          leafIndex,
          treeSize: size,
        });
      }
      for (const [prevSize, prevRoot] of RUST_RFC6962_KAT_ROOTS) {
        if (prevSize > size) {
          continue;
        }
        expectValidTileConsistencyProof(allTiles, {
          firstRoot: prevRoot,
          firstTreeSize: prevSize,
          secondRoot: expectedRoot,
          secondTreeSize: size,
        });
      }
    }
  });

  test("matches every honest Lean 4 inclusion and consistency vector over RFC 6962 hashing", () => {
    const vectors = JSON.parse(
      readFileSync(LEAN_VECTORS_PATH, "utf8"),
    ) as LeanTransparencyVectorFile;
    const leaves = Array.from({ length: vectors.bounds.leafCount }, (_, i) =>
      rfc6962TestLeafHash(`lean-leaf-${i}`),
    );
    const allTiles = buildAllHeight8Tiles(leaves);

    const spanCache = new Map<string, string>();
    const hashSpan = ([start, count]: LeanSubtreeSpan): string => {
      const key = `${start}:${count}`;
      const cached = spanCache.get(key);
      if (cached !== undefined) {
        return cached;
      }
      const root = referenceRfc6962Root(leaves.slice(start, start + count));
      spanCache.set(key, root);
      return root;
    };

    let honestInclusionCount = 0;
    for (const vector of vectors.inclusion) {
      if (vector.label !== "honest" || vector.expect !== "ok") {
        continue;
      }
      honestInclusionCount += 1;
      const subset = selectTileSubset(
        allTiles,
        requiredTilesForInclusionProof(vector.leafIndex, vector.treeSize),
      );
      const actualPath = buildInclusionProofFromTiles(
        vector.leafIndex,
        vector.treeSize,
        subset,
      );
      expect(actualPath).toEqual(vector.auditPath.map(hashSpan));
      expect(
        verifyRfc6962InclusionProof({
          auditPath: actualPath,
          expectedRoot: hashSpan([0, vector.treeSize]),
          leafHash: leaves[vector.leafIndex] ?? "",
          leafIndex: vector.leafIndex,
          treeSize: vector.treeSize,
        }),
      ).toBe(true);
    }

    let honestConsistencyCount = 0;
    for (const vector of vectors.consistency) {
      if (vector.label !== "honest" || vector.expect !== "ok") {
        continue;
      }
      honestConsistencyCount += 1;
      const subset = selectTileSubset(
        allTiles,
        requiredTilesForConsistencyProof(
          vector.previousTreeSize,
          vector.treeSize,
        ),
      );
      const actualNodes = buildConsistencyProofFromTiles(
        vector.previousTreeSize,
        vector.treeSize,
        subset,
      );
      expect(actualNodes).toEqual(vector.nodes.map(hashSpan));
      expect(
        verifyRfc6962ConsistencyProof({
          firstRoot: hashSpan([0, vector.previousTreeSize]),
          firstTreeSize: vector.previousTreeSize,
          nodeHashes: actualNodes,
          secondRoot: hashSpan([0, vector.treeSize]),
          secondTreeSize: vector.treeSize,
        }),
      ).toBe(true);
    }

    expect(honestInclusionCount).toBeGreaterThan(500);
    expect(honestConsistencyCount).toBeGreaterThan(500);
  });

  test("builds valid multi-tile proofs across level 0 and level 1 boundaries (515 leaves)", () => {
    const totalLeaves = 515;
    const leaves = Array.from({ length: totalLeaves }, (_, i) =>
      rfc6962TestLeafHash(`multi-tile-leaf-${i}`),
    );
    const allTiles = buildAllHeight8Tiles(leaves);

    // 515 leaves -> level 0 tiles (0,0)=256, (0,1)=256, (0,2)=3; level 1 tile (1,0)=2.
    expect(committedTileWidth(totalLeaves, 0, 0)).toBe(256);
    expect(committedTileWidth(totalLeaves, 0, 1)).toBe(256);
    expect(committedTileWidth(totalLeaves, 0, 2)).toBe(3);
    expect(committedTileWidth(totalLeaves, 0, 3)).toBe(0);
    expect(committedTileWidth(totalLeaves, 1, 0)).toBe(2);
    expect(committedTileWidth(totalLeaves, 1, 1)).toBe(0);
    expect(committedTileWidth(totalLeaves, 2, 0)).toBe(0);

    // Partial-width slice of grown tile (0, 0) yields exact prefix.
    const tile0 = allTiles.get("0:0");
    expect(tile0).toBeDefined();
    if (tile0) {
      expect(sliceTileHashesHex(tile0, 5)).toBe(leaves.slice(0, 5).join(""));
    }

    const sizesToCheck = [255, 256, 257, 300, 511, 512, 513, 515];
    const roots = new Map<number, string>(
      sizesToCheck.map((size) => [
        size,
        referenceRfc6962Root(leaves.slice(0, size)),
      ]),
    );

    for (const treeSize of sizesToCheck) {
      const sampleIndices = [
        0,
        1,
        127,
        128,
        254,
        255,
        256,
        treeSize - 2,
        treeSize - 1,
      ].filter((idx) => idx >= 0 && idx < treeSize);
      for (const leafIndex of new Set(sampleIndices)) {
        expectValidTileInclusionProof(allTiles, {
          expectedRoot: roots.get(treeSize) ?? "",
          leafHash: leaves[leafIndex] ?? "",
          leafIndex,
          maxRequiredTiles: 8,
          treeSize,
        });
      }
    }

    for (const first of [0, 1, 128, 255, 256, 257, 511, 512]) {
      const firstRoot =
        first === 0
          ? RFC6962_EMPTY_TREE_HASH
          : referenceRfc6962Root(leaves.slice(0, first));
      for (const second of [256, 257, 512, 515]) {
        if (first > second) {
          continue;
        }
        expectValidTileConsistencyProof(allTiles, {
          firstRoot,
          firstTreeSize: first,
          maxRequiredTiles: 16,
          secondRoot: roots.get(second) ?? "",
          secondTreeSize: second,
        });
      }
    }
  });

  test("rejects out-of-bounds indices, invalid hex digests, and missing/short tiles", () => {
    expect(() => rfc6962NodeHashHex("not-hex", "a".repeat(64))).toThrow();
    expect(() => requiredTilesForInclusionProof(0, 0)).toThrow();
    expect(() => requiredTilesForInclusionProof(3, 3)).toThrow();
    expect(() => requiredTilesForConsistencyProof(4, 3)).toThrow();
    expect(committedTileWidth(-1, 0, 0)).toBe(0);
    expect(committedTileWidth(10, 8, 0)).toBe(0);

    const shortTile: StoredTransparencyTile = {
      hashesHex: "a".repeat(64),
      tileIndex: 0,
      tileLevel: 0,
      tileWidth: 1,
    };
    expect(() => sliceTileHashesHex(shortTile, 2)).toThrow();
    expect(() =>
      buildInclusionProofFromTiles(0, 2, new Map([["0:0", shortTile]])),
    ).toThrow("Incomplete transparency tile");
    expect(() => buildConsistencyProofFromTiles(1, 2, new Map())).toThrow(
      "Missing transparency tile",
    );
  });
});
