import { describe, expect, test } from "bun:test";
import {
  appendLeafHashesToTiles,
  computeTreeRootFromTiles,
  requiredTilesForAppend,
} from "./tileAppender";
import {
  buildConsistencyProofFromTiles,
  buildInclusionProofFromTiles,
  RFC6962_EMPTY_TREE_HASH,
  requiredTilesForConsistencyProof,
  requiredTilesForInclusionProof,
  type StoredTransparencyTile,
  tileCoordinateKey,
} from "./tileEngine";
import {
  buildAllHeight8Tiles,
  referenceRfc6962Root,
  rfc6962TestLeafHash,
  verifyRfc6962ConsistencyProof,
  verifyRfc6962InclusionProof,
} from "./tileEngine.testFixtures";

const RUST_RFC6962_KAT_ROOTS: readonly (readonly [number, string])[] = [
  [0, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"],
  [1, "6e7a1aa40f71e32783a0ca009c00878a3954c1a353e19fb4c70ac02a595b99eb"],
  [2, "9a97499308af2973302fc60e1e2eec20d61c1082d3265762785d857c86aeb822"],
  [3, "b21e50b981f2768cb83416a7d52b441eac332f72e60f559c911e0395bb462e7d"],
  [4, "0ef537b52b13b3e2c4cdc9937a0635f56961449f050a21440d1967b8d1ded267"],
  [5, "871a9b25f5d0b41abae48a93071c2bd139a20fba806b29965ed7ea8e3ca6cbf0"],
  [6, "e7d313c04e94558ef217d1b3f459b0402093b4fb74b2a389e35676fa26746c58"],
  [7, "caffd55513d1b1ab1745b2ab7de5dad099f4f45c33da8ad07487fbaaf146c057"],
  [8, "2e5a0b05b721d9cc102eebf510808cc0440e687225fb281debf07bc0cab5bcef"],
  [9, "8e117f8315970400813832e7da66f21dce2e7c31ab64aa5799d4f8c57cf190de"],
];

function selectSubset(
  store: ReadonlyMap<string, StoredTransparencyTile>,
  coords: readonly { readonly tileIndex: number; readonly tileLevel: number }[],
): Map<string, StoredTransparencyTile> {
  const subset = new Map<string, StoredTransparencyTile>();
  for (const coord of coords) {
    const key = tileCoordinateKey(coord);
    const tile = store.get(key);
    expect(tile).toBeDefined();
    if (tile !== undefined) {
      subset.set(key, tile);
    }
  }
  return subset;
}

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
        selectSubset(store, needed),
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
        selectSubset(store, needed),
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
    for (const prev of checkpoints) {
      const proof = buildConsistencyProofFromTiles(
        prev.size,
        totalLeaves,
        selectSubset(
          store,
          requiredTilesForConsistencyProof(prev.size, totalLeaves),
        ),
      );
      expect(
        verifyRfc6962ConsistencyProof({
          firstRoot: prev.root,
          firstTreeSize: prev.size,
          nodeHashes: proof,
          secondRoot: checkpoints[checkpoints.length - 1]?.root ?? "",
          secondTreeSize: totalLeaves,
        }),
      ).toBe(true);
    }

    const finalRoot = checkpoints[checkpoints.length - 1]?.root ?? "";
    for (const leafIndex of [0, 1, 254, 255, 256, 511, 512, 514]) {
      const auditPath = buildInclusionProofFromTiles(
        leafIndex,
        totalLeaves,
        selectSubset(
          store,
          requiredTilesForInclusionProof(leafIndex, totalLeaves),
        ),
      );
      expect(
        verifyRfc6962InclusionProof({
          auditPath,
          expectedRoot: finalRoot,
          leafHash: leaves[leafIndex] ?? "",
          leafIndex,
          treeSize: totalLeaves,
        }),
      ).toBe(true);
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
