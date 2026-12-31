import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  RFC6962_EMPTY_TREE_HASH_HEX,
  verifyRfc9162ConsistencyProof,
} from "./rfc9162Consistency";
import { rfc6962Leaf, treeHash } from "./witnessWorker.testFixtures";

type LeanSubtreeSpan = readonly [lo: number, size: number];

interface LeanConsistencyVector {
  readonly expect: string;
  readonly label: string;
  readonly nodes: readonly LeanSubtreeSpan[];
  readonly previousRoot: LeanSubtreeSpan;
  readonly previousTreeSize: number;
  readonly root: LeanSubtreeSpan;
  readonly treeSize: number;
}

interface LeanTransparencyVectorFile {
  readonly bounds: { readonly leafCount: number };
  readonly consistency: readonly LeanConsistencyVector[];
}

const LEAN_VECTORS_PATH = resolve(
  import.meta.dir,
  "../../../formal/lean/vectors/transparency.json",
);

describe("verifyRfc9162ConsistencyProof", () => {
  test("replays every Lean 4 consistency vector over RFC 6962 binary hashing", () => {
    const raw = readFileSync(LEAN_VECTORS_PATH, "utf8");
    const vectors = JSON.parse(raw) as LeanTransparencyVectorFile;
    const leaves = Array.from({ length: vectors.bounds.leafCount }, (_, i) =>
      rfc6962Leaf(i, "lean-leaf"),
    );
    const cache = new Map<string, Uint8Array>();

    let verifiedHonest = 0;
    let rejectedNegatives = 0;
    let rejectedMutations = 0;
    for (const vector of vectors.consistency) {
      const [prevLo, prevSize] = vector.previousRoot;
      const [rootLo, rootSize] = vector.root;
      const firstRoot = treeHash(leaves, prevLo, prevLo + prevSize, cache);
      const secondRoot = treeHash(leaves, rootLo, rootLo + rootSize, cache);
      const proofNodes = vector.nodes.map(([lo, size]) =>
        treeHash(leaves, lo, lo + size, cache),
      );
      const result = verifyRfc9162ConsistencyProof({
        firstRoot,
        firstTreeSize: vector.previousTreeSize,
        proofNodes,
        secondRoot,
        secondTreeSize: vector.treeSize,
      });

      if (vector.expect === "ok") {
        expect(result.ok, vector.label).toBe(true);
        verifiedHonest += 1;

        if (proofNodes.length > 0) {
          const mutated = proofNodes.map((node) => new Uint8Array(node));
          const first = mutated[0];
          if (first !== undefined && first[0] !== undefined) {
            first[0] ^= 0xff;
          }
          const bad = verifyRfc9162ConsistencyProof({
            firstRoot,
            firstTreeSize: vector.previousTreeSize,
            proofNodes: mutated,
            secondRoot,
            secondTreeSize: vector.treeSize,
          });
          expect(bad.ok, `${vector.label} (mutated)`).toBe(false);
          rejectedMutations += 1;
        }
      } else {
        expect(result.ok, vector.label).toBe(false);
        rejectedNegatives += 1;
      }
    }

    expect(verifiedHonest).toBeGreaterThan(200);
    expect(rejectedNegatives).toBeGreaterThan(50);
    expect(rejectedMutations).toBeGreaterThan(150);
  });

  test("rejects rollback, equal-size root fork, invalid empty root, and overlong proofs", () => {
    const empty = new Uint8Array(
      Buffer.from(RFC6962_EMPTY_TREE_HASH_HEX, "hex"),
    );
    const rootA = new Uint8Array(32).fill(0x11);
    const rootB = new Uint8Array(32).fill(0x22);

    expect(
      verifyRfc9162ConsistencyProof({
        firstRoot: empty,
        firstTreeSize: 0,
        proofNodes: [],
        secondRoot: empty,
        secondTreeSize: 0,
      }).ok,
    ).toBe(true);

    expect(
      verifyRfc9162ConsistencyProof({
        firstRoot: rootA,
        firstTreeSize: 0,
        proofNodes: [],
        secondRoot: rootA,
        secondTreeSize: 1,
      }).ok,
    ).toBe(false);

    expect(
      verifyRfc9162ConsistencyProof({
        firstRoot: rootA,
        firstTreeSize: 5,
        proofNodes: [],
        secondRoot: rootB,
        secondTreeSize: 5,
      }).ok,
    ).toBe(false);

    expect(
      verifyRfc9162ConsistencyProof({
        firstRoot: rootA,
        firstTreeSize: 5,
        proofNodes: [],
        secondRoot: rootA,
        secondTreeSize: 4,
      }).ok,
    ).toBe(false);

    const tooManyNodes = Array.from({ length: 64 }, () =>
      new Uint8Array(32).fill(0xaa),
    );
    expect(
      verifyRfc9162ConsistencyProof({
        firstRoot: rootA,
        firstTreeSize: 1,
        proofNodes: tooManyNodes,
        secondRoot: rootB,
        secondTreeSize: 2,
      }).ok,
    ).toBe(false);
  });
});
