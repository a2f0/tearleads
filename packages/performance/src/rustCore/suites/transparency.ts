import {
  computeKeyingDomainHash,
  computeTransparencyMerkleRoot,
  createTransparencyConsistencyProof,
  createTransparencyInclusionProof,
  type TransparencyTreeCheckpoint,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "@tearleads/crypto";
import { type BenchmarkSuite, crossCheck, type OperationSpec } from "../suite";

const TREE_SIZE = 256;
const PREVIOUS_TREE_SIZE = 100;
const LEAF_INDEX = 100;
const LOG_ID = "benchmark-transparency-log";

function checkpoint(
  treeSize: number,
  rootHash: string,
): TransparencyTreeCheckpoint {
  return { logId: LOG_ID, treeSize, rootHash };
}

async function prepare(): Promise<readonly OperationSpec[]> {
  const leaves = await Promise.all(
    Array.from({ length: TREE_SIZE }, (_, index) =>
      computeKeyingDomainHash("tearleads.keying.access-event-body", {
        fixture: `benchmark-transparency-leaf-${index}`,
      }),
    ),
  );
  const head = checkpoint(
    TREE_SIZE,
    await computeTransparencyMerkleRoot(leaves),
  );
  const previousHead = checkpoint(
    PREVIOUS_TREE_SIZE,
    await computeTransparencyMerkleRoot(leaves.slice(0, PREVIOUS_TREE_SIZE)),
  );
  const inclusion = {
    leafHash: leaves[LEAF_INDEX] ?? "",
    checkpoint: head,
    proof: await createTransparencyInclusionProof(leaves, LEAF_INDEX),
  };
  const consistency = {
    previousCheckpoint: previousHead,
    checkpoint: head,
    proof: await createTransparencyConsistencyProof(leaves, PREVIOUS_TREE_SIZE),
  };

  crossCheck(
    (await verifyTransparencyInclusionProof(inclusion)).ok &&
      (await verifyTransparencyConsistencyProof(consistency)).ok,
    "an honest transparency proof does not verify",
  );
  crossCheck(
    !(
      await verifyTransparencyInclusionProof({
        ...inclusion,
        leafHash: leaves[LEAF_INDEX + 1] ?? "",
      })
    ).ok &&
      !(
        await verifyTransparencyConsistencyProof({
          ...consistency,
          previousCheckpoint: checkpoint(PREVIOUS_TREE_SIZE, head.rootHash),
        })
      ).ok,
    "a transparency proof verifies for a leaf or root it does not commit to",
  );

  return [
    {
      id: "transparency.merkle-root-256",
      group: "Merkle tree",
      label: `Tree root (${TREE_SIZE} leaves)`,
      iterationsPerSample: 30,
      activeBackend: "js",
      runActive: async () => {
        await computeTransparencyMerkleRoot(leaves);
      },
    },
    {
      id: "transparency.inclusion-verify-256",
      group: "Merkle proofs",
      label: `Inclusion proof verify (${TREE_SIZE} leaves)`,
      iterationsPerSample: 600,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyTransparencyInclusionProof(inclusion)).ok) {
          throw new Error("inclusion proof refused");
        }
      },
    },
    {
      id: "transparency.consistency-verify-256",
      group: "Merkle proofs",
      label: `Consistency proof verify (${PREVIOUS_TREE_SIZE} to ${TREE_SIZE} leaves)`,
      iterationsPerSample: 600,
      activeBackend: "js",
      runActive: async () => {
        if (!(await verifyTransparencyConsistencyProof(consistency)).ok) {
          throw new Error("consistency proof refused");
        }
      },
    },
  ];
}

/** Slice 2B: the RFC 9162 Merkle tree and proofs behind `TransparencyService`. */
export const transparencySuite: BenchmarkSuite = {
  id: "transparency",
  label: "Transparency Merkle proofs",
  prepare,
};
