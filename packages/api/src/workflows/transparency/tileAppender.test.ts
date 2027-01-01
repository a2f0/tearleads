import { describe, expect, test } from "bun:test";
import {
  appendLeafHashesToTiles,
  computeTreeRootFromTiles,
  requiredTilesForAppend,
} from "./tileAppender";
import {
  RFC6962_EMPTY_TREE_HASH,
  type StoredTransparencyTile,
  tileCoordinateKey,
} from "./tileEngine";
import {
  buildAllHeight8Tiles,
  expectValidTileConsistencyProof,
  expectValidTileInclusionProof,
  RUST_RFC6962_KAT_ROOTS,
  referenceRfc6962Root,
  rfc6962TestLeafHash,
  selectTileSubset,
} from "./tileEngine.testFixtures";

describe("incremental height-8 tile appender", () => {
  test("matches all 10 pinned Rust RFC 6962 KAT roots across single-leaf incremental appends", () => {
    const leaves = Array.from({ length: 9 }, (_, index) =>
      rfc6962TestLeafHash(`rfc6962-kat-leaf-${index}`),
    );
    const store = new Map<string, StoredTransparencyTile>();

    expect(computeTreeRootFromTiles(0, store)).toBe(RFC6962_EMPTY_TREE_HASH);
    expect(computeTreeRootFromTiles(0, store)).toBe(
      RUST_RFC6962_KAT_ROOTS[0]?.[1] ?? "",
    );

    for (let size = 1; size <= leaves.length; size += 1) {
      const needed = requiredTilesForAppend(size - 1, 1);
      expect(needed.length).toBeLessThanOrEqual(8);
      const result = appendLeafHashesToTiles(
        size - 1,
        selectTileSubset(store, needed),
        [leaves[size - 1] ?? ""],
      );
      expect(result.newTreeSize).toBe(size);
      expect(result.newLogRoot).toBe(RUST_RFC6962_KAT_ROOTS[size]?.[1] ?? "");
      for (const tile of result.updatedTiles) {
        store.set(tileCoordinateKey(tile), tile);
      }
      expect(computeTreeRootFromTiles(size, store)).toBe(result.newLogRoot);
    }

    expect(store).toEqual(buildAllHeight8Tiles(leaves));
  });

  test("matches full tile rebuild across multi-level chunked appends (255 -> 256 -> 257 -> 512 -> 515)", () => {
    const totalLeaves = 515;
    const leaves = Array.from({ length: totalLeaves }, (_, index) =>
      rfc6962TestLeafHash(`chunked-leaf-${index}`),
    );
    // Explicitly hit every tricky boundary: 0->1, 1->8, 8->255, 255->256,
    // 256->257 (reads untouched level-1 tile (1,0) for root!), 257->512, 512->515.
    const chunkSizes = [1, 7, 247, 1, 1, 255, 3];
    const store = new Map<string, StoredTransparencyTile>();
    const checkpoints: { readonly root: string; readonly size: number }[] = [
      { root: RFC6962_EMPTY_TREE_HASH, size: 0 },
    ];

    let currentSize = 0;
    for (const chunkSize of chunkSizes) {
      const needed = requiredTilesForAppend(currentSize, chunkSize);
      expect(needed.length).toBeLessThanOrEqual(8);
      const batch = leaves.slice(currentSize, currentSize + chunkSize);
      const appended = appendLeafHashesToTiles(
        currentSize,
        selectTileSubset(store, needed),
        batch,
      );
      currentSize = appended.newTreeSize;
      for (const tile of appended.updatedTiles) {
        store.set(tileCoordinateKey(tile), tile);
      }

      const expectedRoot = referenceRfc6962Root(leaves.slice(0, currentSize));
      expect(appended.newLogRoot).toBe(expectedRoot);
      expect(store).toEqual(buildAllHeight8Tiles(leaves.slice(0, currentSize)));
      checkpoints.push({ root: appended.newLogRoot, size: currentSize });
    }

    expect(currentSize).toBe(totalLeaves);
    const finalRoot = checkpoints[checkpoints.length - 1]?.root ?? "";
    for (const prev of checkpoints) {
      expectValidTileConsistencyProof(store, {
        firstRoot: prev.root,
        firstTreeSize: prev.size,
        secondRoot: finalRoot,
        secondTreeSize: totalLeaves,
      });
    }

    for (const leafIndex of [0, 1, 254, 255, 256, 511, 512, 514]) {
      expectValidTileInclusionProof(store, {
        expectedRoot: finalRoot,
        leafHash: leaves[leafIndex] ?? "",
        leafIndex,
        treeSize: totalLeaves,
      });
    }
  });

  test("rejects invalid bounds, malformed leaf hashes, and missing partial frontier tiles", () => {
    const validHash = "ab".repeat(32);
    expect(() => requiredTilesForAppend(-1, 1)).toThrow();
    expect(() => requiredTilesForAppend(0, 0)).toThrow();
    expect(() => appendLeafHashesToTiles(0, new Map(), [])).toThrow();
    expect(() => appendLeafHashesToTiles(0, new Map(), ["bad-hex"])).toThrow();
    expect(() => appendLeafHashesToTiles(1, new Map(), [validHash])).toThrow(
      "Expected existing partial tile (0, 0) with width 1",
    );
  });
});
