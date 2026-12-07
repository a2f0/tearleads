import {
  createTransparencyServiceClient,
  type TransparencyServiceClient,
} from "@tearleads/core";
import {
  bytesToHex,
  computeKeyingDomainHash,
  computeTransparencyMerkleRoot,
  createTransparencyConsistencyProof,
  createTransparencyInclusionProof,
  hexToBytes,
  type TransparencyTreeCheckpoint,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "@tearleads/crypto";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  type SuiteContext,
} from "../suite";

const TREE_SIZE = 256;
const PREVIOUS_TREE_SIZE = 100;
const LEAF_INDEX = 100;
const LOG_ID = "benchmark-transparency-log";
const DIGEST_BYTES = 32;

function checkpoint(
  treeSize: number,
  rootHash: string,
): TransparencyTreeCheckpoint {
  return { logId: LOG_ID, treeSize, rootHash };
}

/** Hashes as the service takes them: raw bytes, concatenated. */
function pack(hashes: readonly string[]): Uint8Array {
  const packed = new Uint8Array(hashes.length * DIGEST_BYTES);
  hashes.forEach((hash, index) => {
    packed.set(hexToBytes(hash), index * DIGEST_BYTES);
  });
  return packed;
}

function wireCheckpoint({
  logId,
  rootHash,
  treeSize,
}: TransparencyTreeCheckpoint) {
  return { logId, treeSize: BigInt(treeSize), rootHash: hexToBytes(rootHash) };
}

/** Whether a verification response is an acceptance. */
function accepts(response: {
  readonly outcome: { readonly case: string | undefined };
}): boolean {
  return response.outcome.case === "accepted";
}

/**
 * The root derived apart from the service: the node hash from the canonical
 * JSON engine, folded over a full tree level by level. A baseline is never
 * recorded against a root only the service vouches for.
 */
async function independentRoot(leaves: readonly string[]): Promise<string> {
  let level = [...leaves];
  while (level.length > 1) {
    const parents: string[] = [];
    for (let index = 0; index < level.length; index += 2) {
      parents.push(
        await computeKeyingDomainHash("tearleads.keying.transparency-node", {
          leftHash: level[index] ?? "",
          rightHash: level[index + 1] ?? "",
          version: 1,
        }),
      );
    }
    level = parents;
  }
  return level[0] ?? "";
}

/** One tree, an honest proof of each kind, and the same inputs on the wire. */
async function buildFixtures() {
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
  return {
    leaves,
    head,
    inclusion,
    consistency,
    packedLeaves: pack(leaves),
    wireInclusion: {
      leafHash: hexToBytes(inclusion.leafHash),
      checkpoint: wireCheckpoint(head),
      proof: {
        treeSize: BigInt(TREE_SIZE),
        leafIndex: BigInt(LEAF_INDEX),
        auditPath: pack(inclusion.proof.auditPath),
      },
    },
    wireConsistency: {
      previousCheckpoint: wireCheckpoint(previousHead),
      checkpoint: wireCheckpoint(head),
      proof: {
        previousTreeSize: BigInt(PREVIOUS_TREE_SIZE),
        treeSize: BigInt(TREE_SIZE),
        nodeHashes: pack(consistency.proof.nodeHashes),
      },
    },
  };
}

type Fixtures = Awaited<ReturnType<typeof buildFixtures>>;

/** `@tearleads/crypto` and `@tearleads/core` accept the honest proofs. */
async function checkHonestProofs(
  transparency: TransparencyServiceClient,
  { consistency, inclusion, wireConsistency, wireInclusion }: Fixtures,
): Promise<void> {
  crossCheck(
    (await verifyTransparencyInclusionProof(inclusion)).ok &&
      (await verifyTransparencyConsistencyProof(consistency)).ok &&
      accepts(transparency.verifyInclusionProof(wireInclusion)) &&
      accepts(transparency.verifyConsistencyProof(wireConsistency)),
    "an honest transparency proof does not verify",
  );
}

/** Both refuse a neighboring leaf and a previous root the tree never had. */
async function checkForgedProofs(
  transparency: TransparencyServiceClient,
  fixtures: Fixtures,
): Promise<void> {
  const { consistency, head, inclusion, leaves } = fixtures;
  const neighbor = leaves[LEAF_INDEX + 1] ?? "";
  const wrongPrevious = checkpoint(PREVIOUS_TREE_SIZE, head.rootHash);
  const refusedByCrypto =
    !(
      await verifyTransparencyInclusionProof({
        ...inclusion,
        leafHash: neighbor,
      })
    ).ok &&
    !(
      await verifyTransparencyConsistencyProof({
        ...consistency,
        previousCheckpoint: wrongPrevious,
      })
    ).ok;
  const refusedByCore =
    !accepts(
      transparency.verifyInclusionProof({
        ...fixtures.wireInclusion,
        leafHash: hexToBytes(neighbor),
      }),
    ) &&
    !accepts(
      transparency.verifyConsistencyProof({
        ...fixtures.wireConsistency,
        previousCheckpoint: wireCheckpoint(wrongPrevious),
      }),
    );
  crossCheck(
    refusedByCrypto && refusedByCore,
    "a transparency proof verifies for a leaf or root it does not commit to",
  );
}

function operations(
  transparency: TransparencyServiceClient,
  fixtures: Fixtures,
): readonly OperationSpec[] {
  const { consistency, inclusion, leaves, packedLeaves } = fixtures;
  const { wireConsistency, wireInclusion } = fixtures;
  return [
    {
      id: "transparency.merkle-root-256",
      group: "Merkle tree",
      label: `Tree root (${TREE_SIZE} leaves)`,
      iterationsPerSample: 30,
      activeBackend: "rust-wasm",
      runActive: async () => {
        await computeTransparencyMerkleRoot(leaves);
      },
      runRust: () => {
        transparency.merkleRoot({ leafHashes: packedLeaves });
      },
    },
    {
      id: "transparency.inclusion-verify-256",
      group: "Merkle proofs",
      label: `Inclusion proof verify (${TREE_SIZE} leaves)`,
      iterationsPerSample: 600,
      activeBackend: "rust-wasm",
      runActive: async () => {
        if (!(await verifyTransparencyInclusionProof(inclusion)).ok) {
          throw new Error("inclusion proof refused");
        }
      },
      runRust: () => {
        if (!accepts(transparency.verifyInclusionProof(wireInclusion))) {
          throw new Error("inclusion proof refused");
        }
      },
    },
    {
      id: "transparency.consistency-verify-256",
      group: "Merkle proofs",
      label: `Consistency proof verify (${PREVIOUS_TREE_SIZE} to ${TREE_SIZE} leaves)`,
      iterationsPerSample: 600,
      activeBackend: "rust-wasm",
      runActive: async () => {
        if (!(await verifyTransparencyConsistencyProof(consistency)).ok) {
          throw new Error("consistency proof refused");
        }
      },
      runRust: () => {
        if (!accepts(transparency.verifyConsistencyProof(wireConsistency))) {
          throw new Error("consistency proof refused");
        }
      },
    },
  ];
}

async function prepare({
  transport,
}: SuiteContext): Promise<readonly OperationSpec[]> {
  const transparency = createTransparencyServiceClient(transport);
  const fixtures = await buildFixtures();
  crossCheck(
    fixtures.head.rootHash === (await independentRoot(fixtures.leaves)) &&
      fixtures.head.rootHash ===
        bytesToHex(
          transparency.merkleRoot({ leafHashes: fixtures.packedLeaves })
            .rootHash,
        ),
    "the tree root differs from the one derived apart from the service",
  );
  await checkHonestProofs(transparency, fixtures);
  await checkForgedProofs(transparency, fixtures);
  return operations(transparency, fixtures);
}

/** Slice 2B: the RFC 9162 Merkle tree and proofs on `TransparencyService`. */
export const transparencySuite: BenchmarkSuite = {
  id: "transparency",
  label: "Transparency Merkle proofs",
  prepare,
};
