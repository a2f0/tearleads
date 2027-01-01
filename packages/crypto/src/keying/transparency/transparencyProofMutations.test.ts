import { expect, test } from "bun:test";
import {
  computeTransparencyMerkleRoot,
  type KeyingVerificationCode,
  type TransparencyConsistencyProof,
  type TransparencyInclusionProof,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "../index";
import {
  checkpoint,
  expectCode,
  foreignNodeHash,
  honestConsistency,
  honestInclusion,
  leafHashes,
  MUTATION_TREE_SIZE,
  replaced,
  swapped,
  withAuditPath,
  withNodes,
} from "./transparencyProofs.testFixtures";

type NodeMutation = readonly [
  name: string,
  hashes: readonly string[],
  code: KeyingVerificationCode,
];

/** Every appended, dropped, replaced and swapped node of an honest proof. */
function nodeMutations(
  nodes: readonly string[],
  foreign: string,
): NodeMutation[] {
  return [
    ["appended node", [...nodes, foreign], "invalid_shape"],
    ...nodes.flatMap((_, index): NodeMutation[] => [
      [
        `dropped node ${index}`,
        nodes.filter((_node, at) => at !== index),
        "missing_dependency",
      ],
      [
        `replaced node ${index}`,
        replaced(nodes, index, foreign),
        "hash_mismatch",
      ],
    ]),
    ...nodes
      .slice(1)
      .map(
        (_, index): NodeMutation => [
          `swapped nodes ${index},${index + 1}`,
          swapped(nodes, index),
          "hash_mismatch",
        ],
      ),
  ];
}

/**
 * Mutation negatives for every prefix and every leaf through size 32: each
 * honest proof is accepted here before deleting or replacing each node,
 * swapping each adjacent pair, or appending a foreign node. These mutations
 * and decoy checkpoints must be refused with the documented error code.
 * The bounded matrices hash thousands of proofs; allow slower CI workers.
 */

test("consistency mutations at every node position through size 32 are refused", async () => {
  const leaves = await leafHashes();
  const foreign = await foreignNodeHash();
  let cases = 0;
  for (let treeSize = 2; treeSize <= MUTATION_TREE_SIZE; treeSize += 1) {
    for (let previous = 1; previous < treeSize; previous += 1) {
      const honest = await honestConsistency(previous, treeSize);
      const nodes = honest.proof.nodeHashes;
      const label = `${previous} → ${treeSize}`;
      const verify = (proof: TransparencyConsistencyProof) =>
        verifyTransparencyConsistencyProof({ ...honest, proof });

      expect((await verify(honest.proof)).ok).toBe(true);
      for (const [name, hashes, code] of nodeMutations(nodes, foreign)) {
        expectCode(
          `${label} ${name}`,
          await verify(withNodes(honest.proof, hashes)),
          code,
        );
        cases += 1;
      }

      // A decoy tree that differs at the last leaf of the prefix: neither
      // its prefix root nor its full root fits the honest proof.
      const decoyLeaves = replaced(
        leaves.slice(0, treeSize),
        previous - 1,
        foreign,
      );
      const decoyPrevious = await computeTransparencyMerkleRoot(
        decoyLeaves.slice(0, previous),
      );
      const decoyCurrent = await computeTransparencyMerkleRoot(decoyLeaves);
      expectCode(
        `${label} decoy previous checkpoint`,
        await verifyTransparencyConsistencyProof({
          ...honest,
          previousCheckpoint: checkpoint(previous, decoyPrevious),
        }),
        "hash_mismatch",
      );
      expectCode(
        `${label} decoy current checkpoint`,
        await verifyTransparencyConsistencyProof({
          ...honest,
          checkpoint: checkpoint(treeSize, decoyCurrent),
        }),
        "hash_mismatch",
      );
      cases += 2;
    }
  }
  // For each 1 <= m < n <= 32: 3 * node count + 2 mutations.
  expect(cases).toBe(7661);
}, 30_000);

test("inclusion mutations at every node position through size 32 are refused", async () => {
  const foreign = await foreignNodeHash();
  let cases = 0;
  for (let treeSize = 1; treeSize <= MUTATION_TREE_SIZE; treeSize += 1) {
    for (let leafIndex = 0; leafIndex < treeSize; leafIndex += 1) {
      const honest = await honestInclusion(treeSize, leafIndex);
      const path = honest.proof.auditPath;
      const label = `leaf ${leafIndex} of ${treeSize}`;
      const verify = (proof: TransparencyInclusionProof) =>
        verifyTransparencyInclusionProof({ ...honest, proof });

      expect((await verify(honest.proof)).ok).toBe(true);
      expectCode(
        `${label} foreign leaf`,
        await verifyTransparencyInclusionProof({
          ...honest,
          leafHash: foreign,
        }),
        "hash_mismatch",
      );
      expectCode(
        `${label} index out of range`,
        await verify({ ...honest.proof, leafIndex: treeSize }),
        "invalid_shape",
      );
      expectCode(
        `${label} tree size mismatch`,
        await verifyTransparencyInclusionProof({
          ...honest,
          checkpoint: checkpoint(treeSize + 1, honest.checkpoint.rootHash),
        }),
        "object_mismatch",
      );
      cases += 3;
      for (const [name, hashes, code] of nodeMutations(path, foreign)) {
        expectCode(
          `${label} ${name}`,
          await verify(withAuditPath(honest.proof, hashes)),
          code,
        );
        cases += 1;
      }
      if (treeSize > 1) {
        // The path belongs to one leaf position; another position either
        // needs a different path length or folds it in the wrong order.
        const misattributed = await verify({
          ...honest.proof,
          leafIndex: (leafIndex + 1) % treeSize,
        });
        expect(misattributed.ok).toBe(false);
        cases += 1;
      }
    }
  }
  // Every leaf through size 32, including the empty path at size 1.
  expect(cases).toBe(9168);
}, 30_000);
