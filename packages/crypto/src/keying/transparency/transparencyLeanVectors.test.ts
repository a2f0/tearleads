import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  computeTransparencyMerkleRoot,
  createTransparencyConsistencyProof,
  createTransparencyInclusionProof,
  type KeyingVerificationResult,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "../index";
import { checkpoint, leafHashes } from "./transparencyProofs.testFixtures";

/**
 * Replays the Lean model's transparency vectors (#2192 Gate F3) through the
 * production generator and verifiers. The fixture names every digest by the
 * leaf range it is the root of; this suite hashes the same ranges with the
 * real domain hashes, must reproduce every honest proof the model generates,
 * and must reach every outcome the model records, refusal code included.
 * Regenerate the fixture with `bun run generate:protocol-proof-vectors`.
 */

const FIXTURE_PATH = join(
  import.meta.dir,
  "../../../../../formal/lean/vectors/transparency.json",
);

type LeafRange = readonly [lo: number, size: number];

interface LabeledVector {
  readonly label: string;
  readonly expect: string;
}

interface ConsistencyVector extends LabeledVector {
  readonly previousTreeSize: number;
  readonly previousRoot: LeafRange;
  readonly treeSize: number;
  readonly root: LeafRange;
  readonly nodes: readonly LeafRange[];
}

interface InclusionVector extends LabeledVector {
  readonly leaf: number;
  readonly leafIndex: number;
  readonly treeSize: number;
  readonly root: LeafRange;
  readonly auditPath: readonly LeafRange[];
}

interface CheckpointConsistencyVector extends LabeledVector {
  readonly previousLogId: number;
  readonly previousTreeSize: number;
  readonly previousRoot: LeafRange;
  readonly currentLogId: number;
  readonly currentTreeSize: number;
  readonly currentRoot: LeafRange;
  readonly proofPreviousTreeSize: number;
  readonly proofTreeSize: number;
  readonly nodes: readonly LeafRange[];
}

interface CheckpointInclusionVector extends LabeledVector {
  readonly logId: number;
  readonly checkpointTreeSize: number;
  readonly root: LeafRange;
  readonly leaf: number;
  readonly leafIndex: number;
  readonly proofTreeSize: number;
  readonly auditPath: readonly LeafRange[];
}

interface VectorFixture {
  readonly bounds: {
    readonly leafCount: number;
    readonly maxHonestSize: number;
  };
  readonly consistency: readonly ConsistencyVector[];
  readonly inclusion: readonly InclusionVector[];
  readonly checkpointConsistency: readonly CheckpointConsistencyVector[];
  readonly checkpointInclusion: readonly CheckpointInclusionVector[];
}

let fixturePromise: Promise<VectorFixture> | undefined;
function fixture(): Promise<VectorFixture> {
  fixturePromise ??= Bun.file(FIXTURE_PATH).json();
  return fixturePromise;
}

async function rangeHasher(): Promise<(range: LeafRange) => Promise<string>> {
  const [leaves, { bounds }] = await Promise.all([leafHashes(), fixture()]);
  if (bounds.leafCount > leaves.length) {
    throw new Error(
      `fixture needs ${bounds.leafCount} leaves, test fixtures have ${leaves.length}`,
    );
  }
  const roots = new Map<string, Promise<string>>();
  return (range) => {
    const [lo, size] = range;
    const key = `${lo}:${size}`;
    let rootHash = roots.get(key);
    if (rootHash === undefined) {
      rootHash = computeTransparencyMerkleRoot(leaves.slice(lo, lo + size));
      roots.set(key, rootHash);
    }
    return rootHash;
  };
}

function outcome(result: KeyingVerificationResult<unknown>): string {
  return result.ok ? "ok" : result.error.code;
}

function makeCheckpoint(treeSize: number, rootHash: string, id?: number) {
  return id === undefined
    ? checkpoint(treeSize, rootHash)
    : { logId: `lean-vector-log-${id}`, treeSize, rootHash };
}

async function checkHonestNodes(
  isHonest: boolean,
  name: string,
  expectedNodes: readonly string[],
  generate: () => Promise<readonly string[]>,
): Promise<string | undefined> {
  if (!isHonest) return undefined;
  return Bun.deepEquals(await generate(), expectedNodes)
    ? undefined
    : `${name}: generated proof differs from the model`;
}

function expectOutcomes(
  vectors: readonly LabeledVector[],
  expected: readonly string[],
): void {
  expect(new Set(vectors.map((vector) => vector.expect))).toEqual(
    new Set(expected),
  );
}

async function replayVectors<T extends LabeledVector>(
  vectors: readonly T[],
  run: (vector: T) => Promise<{
    readonly name: string;
    readonly result: KeyingVerificationResult<unknown>;
    readonly extraMismatch?: string | undefined;
  }>,
): Promise<void> {
  const mismatches: string[] = [];
  for (const vector of vectors) {
    const { name, result, extraMismatch } = await run(vector);
    if (extraMismatch) mismatches.push(extraMismatch);
    const actual = outcome(result);
    if (actual !== vector.expect) {
      mismatches.push(`${name}: expected ${vector.expect}, got ${actual}`);
    }
  }
  expect(mismatches).toEqual([]);
}

function checkConsistencyVector(
  hash: (range: LeafRange) => Promise<string>,
  vector: {
    readonly previousLogId?: number;
    readonly previousTreeSize: number;
    readonly previousRoot: LeafRange;
    readonly currentLogId?: number;
    readonly currentTreeSize: number;
    readonly currentRoot: LeafRange;
    readonly proofPreviousTreeSize: number;
    readonly proofTreeSize: number;
    readonly nodeHashes: readonly string[];
  },
): Promise<KeyingVerificationResult<unknown>> {
  return Promise.all([
    hash(vector.previousRoot),
    hash(vector.currentRoot),
  ]).then(([previousRootHash, currentRootHash]) =>
    verifyTransparencyConsistencyProof({
      previousCheckpoint: makeCheckpoint(
        vector.previousTreeSize,
        previousRootHash,
        vector.previousLogId,
      ),
      checkpoint: makeCheckpoint(
        vector.currentTreeSize,
        currentRootHash,
        vector.currentLogId,
      ),
      proof: {
        version: 1,
        previousTreeSize: vector.proofPreviousTreeSize,
        treeSize: vector.proofTreeSize,
        nodeHashes: vector.nodeHashes,
      },
    }),
  );
}

function checkInclusionVector(
  hash: (range: LeafRange) => Promise<string>,
  leafHash: string,
  vector: {
    readonly logId?: number;
    readonly checkpointTreeSize: number;
    readonly root: LeafRange;
    readonly leafIndex: number;
    readonly proofTreeSize: number;
    readonly auditPath: readonly string[];
  },
): Promise<KeyingVerificationResult<unknown>> {
  return hash(vector.root).then((rootHash) =>
    verifyTransparencyInclusionProof({
      leafHash,
      checkpoint: makeCheckpoint(
        vector.checkpointTreeSize,
        rootHash,
        vector.logId,
      ),
      proof: {
        version: 1,
        treeSize: vector.proofTreeSize,
        leafIndex: vector.leafIndex,
        auditPath: vector.auditPath,
      },
    }),
  );
}

test("the Lean vectors cover every bounded size pair and every outcome", async () => {
  const {
    bounds,
    consistency,
    inclusion,
    checkpointConsistency,
    checkpointInclusion,
  } = await fixture();
  const size = bounds.maxHonestSize;
  const honest = (vectors: readonly { label: string }[]) =>
    vectors.filter((vector) => vector.label === "honest").length;

  expect(honest(consistency)).toBe(((size + 1) * (size + 2)) / 2);
  expect(honest(inclusion)).toBe((size * (size + 1)) / 2);
  expectOutcomes(consistency, [
    "ok",
    "equivocation",
    "hash_mismatch",
    "invalid_shape",
    "missing_dependency",
    "rollback",
  ]);
  expectOutcomes(inclusion, [
    "ok",
    "hash_mismatch",
    "invalid_shape",
    "missing_dependency",
  ]);
  expectOutcomes(checkpointConsistency, [
    "ok",
    "equivocation",
    "hash_mismatch",
    "invalid_shape",
    "object_mismatch",
    "rollback",
  ]);
  expectOutcomes(checkpointInclusion, [
    "ok",
    "hash_mismatch",
    "invalid_shape",
    "object_mismatch",
  ]);
});

test("production consistency proofs reach the Lean model's outcomes", async () => {
  const [{ consistency }, hash, leaves] = await Promise.all([
    fixture(),
    rangeHasher(),
    leafHashes(),
  ]);
  await replayVectors(consistency, async (vector) => {
    const name = `${vector.label} ${vector.previousTreeSize} → ${vector.treeSize}`;
    const nodeHashes = await Promise.all(vector.nodes.map(hash));
    const extraMismatch = await checkHonestNodes(
      vector.label === "honest",
      name,
      nodeHashes,
      async () =>
        (
          await createTransparencyConsistencyProof(
            leaves.slice(0, vector.treeSize),
            vector.previousTreeSize,
          )
        ).nodeHashes,
    );
    const result = await checkConsistencyVector(hash, {
      previousTreeSize: vector.previousTreeSize,
      previousRoot: vector.previousRoot,
      currentTreeSize: vector.treeSize,
      currentRoot: vector.root,
      proofPreviousTreeSize: vector.previousTreeSize,
      proofTreeSize: vector.treeSize,
      nodeHashes,
    });
    return { name, result, extraMismatch };
  });
}, 30_000);

test("production inclusion proofs reach the Lean model's outcomes", async () => {
  const [{ inclusion }, hash, leaves] = await Promise.all([
    fixture(),
    rangeHasher(),
    leafHashes(),
  ]);
  await replayVectors(inclusion, async (vector) => {
    const name = `${vector.label} leaf ${vector.leafIndex} of ${vector.treeSize}`;
    const auditPath = await Promise.all(vector.auditPath.map(hash));
    const extraMismatch = await checkHonestNodes(
      vector.label === "honest",
      name,
      auditPath,
      async () =>
        (
          await createTransparencyInclusionProof(
            leaves.slice(0, vector.treeSize),
            vector.leafIndex,
          )
        ).auditPath,
    );
    const result = await checkInclusionVector(hash, leaves[vector.leaf] ?? "", {
      checkpointTreeSize: vector.treeSize,
      root: vector.root,
      leafIndex: vector.leafIndex,
      proofTreeSize: vector.treeSize,
      auditPath,
    });
    return { name, result, extraMismatch };
  });
}, 30_000);

test("production checkpoint consistency proofs reach the Lean model's outcomes", async () => {
  const [{ checkpointConsistency }, hash] = await Promise.all([
    fixture(),
    rangeHasher(),
  ]);
  expect(checkpointConsistency).toHaveLength(15);
  await replayVectors(checkpointConsistency, async (vector) => ({
    name: vector.label,
    result: await checkConsistencyVector(hash, {
      ...vector,
      nodeHashes: await Promise.all(vector.nodes.map(hash)),
    }),
  }));
});

test("production checkpoint inclusion proofs reach the Lean model's outcomes", async () => {
  const [{ checkpointInclusion }, hash, leaves] = await Promise.all([
    fixture(),
    rangeHasher(),
    leafHashes(),
  ]);
  expect(checkpointInclusion).toHaveLength(9);
  await replayVectors(checkpointInclusion, async (vector) => ({
    name: vector.label,
    result: await checkInclusionVector(hash, leaves[vector.leaf] ?? "", {
      ...vector,
      auditPath: await Promise.all(vector.auditPath.map(hash)),
    }),
  }));
});
