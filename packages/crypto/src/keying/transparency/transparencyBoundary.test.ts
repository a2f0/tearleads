import { expect, test } from "bun:test";
import {
  computeTransparencyMerkleRoot,
  createTransparencyConsistencyProof,
  createTransparencyInclusionProof,
  KeyingVerificationError,
  type KeyingVerificationResult,
  type VerifyTransparencyConsistencyProofInput,
  type VerifyTransparencyInclusionProofInput,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "../index";
import { assertTransparencyInclusion } from "./transparencyProofs";
import {
  checkpoint,
  foreignNodeHash,
  honestConsistency,
  honestInclusion,
  leafHashes,
  prefixRoots,
  withAuditPath,
  withNodes,
} from "./transparencyProofs.testFixtures";
import { computeTransparencyNodeHash } from "./transparencyTree";

/**
 * The boundary between this package and the Rust core's Merkle engine: what
 * is refused before a request crosses, what crosses changed, and that every
 * refusal comes back with the code and message the TypeScript engine gave.
 */

type Refusal = readonly [code: string, message: string];

async function thrown(operation: Promise<unknown>): Promise<Refusal> {
  try {
    await operation;
  } catch (error) {
    if (error instanceof KeyingVerificationError) {
      return [error.code, error.message];
    }
    throw error;
  }
  throw new Error("expected a refusal");
}

function refused(result: KeyingVerificationResult<unknown>): Refusal {
  if (result.ok) {
    throw new Error("expected a refusal");
  }
  return [result.error.code, result.error.message];
}

const refusedInclusion = async (input: VerifyTransparencyInclusionProofInput) =>
  refused(await verifyTransparencyInclusionProof(input));

const refusedConsistency = async (
  input: VerifyTransparencyConsistencyProofInput,
) => refused(await verifyTransparencyConsistencyProof(input));

/** Checks the refusal of `honest` input once some of it is overridden. */
function expectRefusals<Input extends object>(
  refusal: (input: Input) => Promise<Refusal>,
  honest: Input,
) {
  return async (overrides: Partial<Input>, ...expected: Refusal) => {
    expect(await refusal({ ...honest, ...overrides })).toEqual([...expected]);
  };
}

const NOT_AN_INDEX = [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 64];

test("proof generation refuses an index or size outside the tree", async () => {
  const leaves = (await leafHashes()).slice(0, 5);
  const outside: Refusal = [
    "invalid_shape",
    "transparency inclusion proof leafIndex is out of bounds",
  ];
  for (const leafIndex of [...NOT_AN_INDEX, 5, 6]) {
    expect(
      await thrown(createTransparencyInclusionProof(leaves, leafIndex)),
    ).toEqual(outside);
  }
  // With no leaves, that refusal wins whatever the index is.
  for (const leafIndex of [0, ...NOT_AN_INDEX]) {
    expect(
      await thrown(createTransparencyInclusionProof([], leafIndex)),
    ).toEqual([
      "invalid_shape",
      "transparency inclusion proof requires at least one leaf",
    ]);
  }
  for (const previousTreeSize of [...NOT_AN_INDEX, 6]) {
    expect(
      await thrown(
        createTransparencyConsistencyProof(leaves, previousTreeSize),
      ),
    ).toEqual([
      "invalid_shape",
      "transparency consistency proof previousTreeSize is out of bounds",
    ]);
  }

  const first = await createTransparencyInclusionProof(leaves, -0);
  expect(first.auditPath).toEqual(
    (await createTransparencyInclusionProof(leaves, 0)).auditPath,
  );
  expect(await createTransparencyConsistencyProof([], 0)).toEqual({
    version: 1,
    previousTreeSize: 0,
    treeSize: 0,
    nodeHashes: [],
  });
});

test("a hash that is not 64 lowercase hex characters never reaches the core", async () => {
  const [left = "", right = ""] = await leafHashes();
  const honest = await honestInclusion(7, 5);
  const malformed = [
    left.toUpperCase(),
    `${left.slice(0, 63)}F`,
    `${left.slice(0, 63)}g`,
    left.slice(0, 63),
    `${left}0`,
    ` ${left.slice(0, 63)}`,
    `${left.slice(0, 63)}é`,
    "",
  ];
  for (const hash of malformed) {
    // These two take hashes from callers that have not read them as hashes.
    expect((await thrown(computeTransparencyNodeHash(hash, right)))[0]).toBe(
      "hash_mismatch",
    );
    expect((await thrown(computeTransparencyNodeHash(left, hash)))[0]).toBe(
      "hash_mismatch",
    );
    expect(
      await thrown(assertTransparencyInclusion({ ...honest, leafHash: hash })),
    ).toEqual([
      "hash_mismatch",
      "transparency inclusion.leafHash must be a 64-character lowercase hex hash",
    ]);
    expect(
      await thrown(
        assertTransparencyInclusion({
          ...honest,
          checkpoint: { ...honest.checkpoint, rootHash: hash },
        }),
      ),
    ).toEqual([
      "hash_mismatch",
      "transparency tree checkpoint.rootHash must be a 64-character lowercase hex hash",
    ]);
    expect(
      await thrown(
        assertTransparencyInclusion({
          ...honest,
          proof: withAuditPath(honest.proof, [left, hash]),
        }),
      ),
    ).toEqual([
      "hash_mismatch",
      "transparency inclusion proof.auditPath[1] must be a 64-character lowercase hex hash",
    ]);
    expect((await thrown(computeTransparencyMerkleRoot([left, hash])))[0]).toBe(
      "hash_mismatch",
    );
  }
  expect(await computeTransparencyNodeHash(left, right)).toBe(
    await computeTransparencyMerkleRoot([left, right]),
  );
});

test("a proof far longer than any tree's is refused as extra nodes", async () => {
  const foreign = await foreignNodeHash();
  const flood = Array.from({ length: 5000 }, () => foreign);

  const inclusion = await honestInclusion(7, 5);
  const longPath = withAuditPath(inclusion.proof, flood);
  expect(await refusedInclusion({ ...inclusion, proof: longPath })).toEqual([
    "invalid_shape",
    "transparency inclusion proof has extra audit path nodes",
  ]);
  // The checks that come before the path still win over it.
  expect(
    (
      await refusedInclusion({
        ...inclusion,
        checkpoint: checkpoint(8, inclusion.checkpoint.rootHash),
        proof: longPath,
      })
    )[0],
  ).toBe("object_mismatch");
  // Every node is still read as a hash, including those that do not cross.
  expect(
    await refusedInclusion({
      ...inclusion,
      proof: withAuditPath(inclusion.proof, [...flood, "not-a-hash"]),
    }),
  ).toEqual([
    "hash_mismatch",
    "transparency inclusion proof.auditPath[5000] must be a 64-character lowercase hex hash",
  ]);

  for (const [previousTreeSize, message] of [
    [3, "transparency consistency proof has extra nodes"],
    [0, "transparency consistency proof for empty tree must be empty"],
    [7, "same-size transparency consistency proof must be empty"],
  ] as const) {
    const honest = await honestConsistency(previousTreeSize, 7);
    const proof = withNodes(honest.proof, flood);
    expect(await refusedConsistency({ ...honest, proof })).toEqual([
      "invalid_shape",
      message,
    ]);
  }
});

test("log ids that differ only in a lone surrogate are not taken for one log", async () => {
  const honest = await honestConsistency(3, 7);
  const verify = async (previousLogId: string, logId: string) =>
    verifyTransparencyConsistencyProof({
      ...honest,
      previousCheckpoint: {
        ...honest.previousCheckpoint,
        logId: previousLogId,
      },
      checkpoint: { ...honest.checkpoint, logId },
    });

  // Protobuf text would carry each of these as the same replacement character.
  for (const [previousLogId, logId] of [
    ["log-\ud800", "log-\ud801"],
    ["log-\ud800", "log-\ufffd"],
    ["log-\ufffd", "log-\udc00"],
    ["log-\ud800", "log-\ud800"],
  ] as const) {
    const result = await verify(previousLogId, logId);
    expect(result.ok).toBe(false);
    expect(refused(result)[0]).toBe("invalid_shape");
    expect(refused(result)[1]).toEndWith(".logId must be well-formed Unicode");
  }
  expect(refused(await verify("log-\ufffd", "log-\ufffe"))).toEqual([
    "object_mismatch",
    "transparency consistency proof log id does not match",
  ]);
  expect(
    (await verify("log-\u00e9-\u{1f512}", "log-\u00e9-\u{1f512}")).ok,
  ).toBe(true);

  // An inclusion check never compares logs, so its checkpoint's id does not
  // cross and is not read.
  const inclusion = await honestInclusion(7, 5);
  const included = await verifyTransparencyInclusionProof({
    ...inclusion,
    checkpoint: { ...inclusion.checkpoint, logId: "log-\ud800" },
  });
  expect(included.ok).toBe(true);
});

test("tree sizes cross exactly up to 64 bits and are refused beyond", async () => {
  const roots = await prefixRoots();
  const [emptyRoot = "", leaf = "", root = ""] = roots;
  const huge = 2 ** 60;
  const tooLarge: Refusal = [
    "invalid_shape",
    "transparency tree size or leaf index exceeds 64 bits",
  ];

  // Above 2^53 a size is still the integer the number holds.
  expect(
    (
      await refusedInclusion({
        leafHash: leaf,
        checkpoint: checkpoint(huge, root),
        proof: { version: 1, treeSize: huge, leafIndex: 0, auditPath: [] },
      })
    )[0],
  ).toBe("missing_dependency");
  expect(
    (
      await refusedInclusion({
        leafHash: leaf,
        checkpoint: checkpoint(huge + 256, root),
        proof: { version: 1, treeSize: huge, leafIndex: 0, auditPath: [] },
      })
    )[0],
  ).toBe("object_mismatch");
  const fromEmpty: VerifyTransparencyConsistencyProofInput = {
    previousCheckpoint: checkpoint(0, emptyRoot),
    checkpoint: checkpoint(huge, root),
    proof: {
      version: 1,
      previousTreeSize: 0,
      treeSize: huge,
      nodeHashes: [],
    },
  };
  expect((await verifyTransparencyConsistencyProof(fromEmpty)).ok).toBe(true);
  expect(
    (
      await refusedConsistency({
        previousCheckpoint: checkpoint(huge, leaf),
        checkpoint: checkpoint(huge, root),
        proof: { ...fromEmpty.proof, previousTreeSize: huge },
      })
    )[0],
  ).toBe("equivocation");

  // 2^64 and above cannot cross, and two such sizes are never told apart or
  // taken for equal: each is refused outright.
  for (const size of [2 ** 64, 2 ** 70, Number.MAX_VALUE]) {
    expect(
      await refusedInclusion({
        leafHash: leaf,
        checkpoint: checkpoint(size, root),
        proof: { version: 1, treeSize: size, leafIndex: 0, auditPath: [] },
      }),
    ).toEqual(tooLarge);
    expect(
      await refusedConsistency({
        previousCheckpoint: checkpoint(size, root),
        checkpoint: checkpoint(size, root),
        proof: { ...fromEmpty.proof, previousTreeSize: size, treeSize: size },
      }),
    ).toEqual(tooLarge);
  }
});

test("every refusal carries the engine's code and message", async () => {
  const roots = await prefixRoots();
  const foreign = await foreignNodeHash();
  const inclusion = await honestInclusion(7, 5);
  const path = inclusion.proof.auditPath;
  const expectInclusionRefused = expectRefusals(refusedInclusion, inclusion);

  await expectInclusionRefused(
    { checkpoint: checkpoint(8, roots[8] ?? "") },
    "object_mismatch",
    "transparency inclusion proof tree size does not match tree head",
  );
  await expectInclusionRefused(
    { proof: { ...inclusion.proof, leafIndex: 7 } },
    "invalid_shape",
    "transparency inclusion proof leafIndex is out of bounds",
  );
  await expectInclusionRefused(
    { proof: withAuditPath(inclusion.proof, path.slice(1)) },
    "missing_dependency",
    "transparency inclusion proof is missing an audit path node",
  );
  await expectInclusionRefused(
    { proof: withAuditPath(inclusion.proof, [...path, foreign]) },
    "invalid_shape",
    "transparency inclusion proof has extra audit path nodes",
  );
  await expectInclusionRefused(
    { leafHash: foreign },
    "hash_mismatch",
    "transparency inclusion proof root does not match tree head",
  );
  // Intentional wire-normalization split vs Rust/Lean (`formal/lean/README.md#limits`):
  // TypeScript rejects `proof.treeSize = 0` via `readPositiveInteger` before
  // crossing to Rust, even when `checkpoint.treeSize > 0` (where Rust/Lean
  // return `object_mismatch`).
  await expectInclusionRefused(
    { proof: { ...inclusion.proof, treeSize: 0, leafIndex: 0, auditPath: [] } },
    "invalid_shape",
    "transparency inclusion proof.treeSize must be a positive integer",
  );

  const consistency = await honestConsistency(3, 7);
  const nodes = consistency.proof.nodeHashes;
  const expectConsistencyRefused = expectRefusals(
    refusedConsistency,
    consistency,
  );

  await expectConsistencyRefused(
    {
      previousCheckpoint: { ...consistency.previousCheckpoint, logId: "other" },
    },
    "object_mismatch",
    "transparency consistency proof log id does not match",
  );
  await expectConsistencyRefused(
    { proof: { ...consistency.proof, previousTreeSize: 4 } },
    "object_mismatch",
    "transparency consistency proof previous tree size does not match",
  );
  await expectConsistencyRefused(
    { proof: { ...consistency.proof, treeSize: 8 } },
    "object_mismatch",
    "transparency consistency proof tree size does not match",
  );
  await expectConsistencyRefused(
    {
      previousCheckpoint: checkpoint(9, roots[9] ?? ""),
      proof: { ...consistency.proof, previousTreeSize: 9 },
    },
    "rollback",
    "transparency tree head is older than the local checkpoint",
  );
  await expectConsistencyRefused(
    {
      previousCheckpoint: checkpoint(0, foreign),
      proof: { ...consistency.proof, previousTreeSize: 0 },
    },
    "hash_mismatch",
    "empty transparency tree checkpoint root is invalid",
  );
  await expectConsistencyRefused(
    {
      previousCheckpoint: checkpoint(7, foreign),
      proof: withNodes({ ...consistency.proof, previousTreeSize: 7 }, []),
    },
    "equivocation",
    "same-size transparency tree head root changed",
  );
  await expectConsistencyRefused(
    { proof: withNodes(consistency.proof, nodes.slice(1)) },
    "missing_dependency",
    "transparency consistency proof is missing a node",
  );
  await expectConsistencyRefused(
    { proof: withNodes(consistency.proof, [...nodes, foreign]) },
    "invalid_shape",
    "transparency consistency proof has extra nodes",
  );
  await expectConsistencyRefused(
    { previousCheckpoint: checkpoint(3, foreign) },
    "hash_mismatch",
    "transparency consistency proof previous root mismatch",
  );
  await expectConsistencyRefused(
    { checkpoint: checkpoint(7, foreign) },
    "hash_mismatch",
    "transparency consistency proof current root mismatch",
  );
});
