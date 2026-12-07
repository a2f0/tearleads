import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { loadLocalWasmTransport } from "./bunLoader";
import type {
  VerifyConsistencyProofResponse,
  VerifyInclusionProofResponse,
} from "./generated/tearleads/core/v1/transparency_pb";
import {
  createTransparencyServiceClient,
  ErrorCode,
  TearleadsCoreError,
  TransparencyRefusalCode,
  type TransparencyServiceClient,
} from "./index";

const DIGEST_BYTES = 32;
const LOG_ID = "binding-test-log";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

function sha256(text: string): Uint8Array {
  return new Uint8Array(createHash("sha256").update(text).digest());
}

/** The node hash from its definition: SHA-256 over the canonical JSON frame. */
function nodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return sha256(
    JSON.stringify({
      domain: "tearleads.keying.transparency-node",
      payload: { leftHash: hex(left), rightHash: hex(right), version: 1 },
    }),
  );
}

const EMPTY_TREE_HASH = sha256(
  JSON.stringify({
    domain: "tearleads.keying.transparency-empty-tree",
    payload: { version: 1 },
  }),
);

function pack(digests: readonly Uint8Array[]): Uint8Array {
  const packed = new Uint8Array(digests.length * DIGEST_BYTES);
  digests.forEach((digest, index) => {
    packed.set(digest, index * DIGEST_BYTES);
  });
  return packed;
}

function leaf(index: number): Uint8Array {
  return sha256(`binding-test-leaf-${index}`);
}

/** The code a verification refused with, or undefined when it did not refuse. */
function refusalCode(
  outcome:
    | VerifyInclusionProofResponse["outcome"]
    | VerifyConsistencyProofResponse["outcome"],
): TransparencyRefusalCode | undefined {
  return outcome.case === "refusal" ? outcome.value.code : undefined;
}

function invalidArgument(run: () => unknown, message: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TearleadsCoreError);
  if (!(caught instanceof TearleadsCoreError)) return;
  expect(caught.code).toBe(ErrorCode.INVALID_ARGUMENT);
  expect(caught.message).toContain(message);
}

describe("Generated TransparencyServiceClient over Rust WASM", () => {
  let transparency: TransparencyServiceClient;
  // The seven-leaf tree, built by hand from the node hash.
  const [l0, l1, l2, l3] = [leaf(0), leaf(1), leaf(2), leaf(3)];
  const [l4, l5, l6] = [leaf(4), leaf(5), leaf(6)];
  const leaves = [l0, l1, l2, l3, l4, l5, l6];
  const leftFour = nodeHash(nodeHash(l0, l1), nodeHash(l2, l3));
  const root = nodeHash(leftFour, nodeHash(nodeHash(l4, l5), l6));
  const checkpoint = { logId: LOG_ID, treeSize: 7n, rootHash: root };

  beforeAll(async () => {
    transparency = createTransparencyServiceClient(
      await loadLocalWasmTransport(),
    );
  });

  test("node, empty-tree, and root hashes are SHA-256 over the canonical frames", () => {
    expect(
      hex(
        transparency.merkleNodeHash({ leftHash: l0, rightHash: l1 }).nodeHash,
      ),
    ).toBe(hex(nodeHash(l0, l1)));
    expect(hex(transparency.merkleRoot().rootHash)).toBe(hex(EMPTY_TREE_HASH));
    expect(hex(transparency.merkleRoot({ leafHashes: l0 }).rootHash)).toBe(
      hex(l0),
    );
    expect(
      hex(transparency.merkleRoot({ leafHashes: pack(leaves) }).rootHash),
    ).toBe(hex(root));
  });

  test("an inclusion proof is generated and verified, and a refusal is answered in band", () => {
    const { outcome } = transparency.createInclusionProof({
      leafHashes: pack(leaves),
      leafIndex: 5n,
    });
    expect(outcome.case).toBe("auditPath");
    if (outcome.case !== "auditPath") return;
    expect(hex(outcome.value)).toBe(hex(pack([l4, l6, leftFour])));

    const proof = { treeSize: 7n, leafIndex: 5n, auditPath: outcome.value };
    const accepted = transparency.verifyInclusionProof({
      leafHash: l5,
      checkpoint,
      proof,
    });
    expect(accepted.outcome.case).toBe("accepted");

    const refused = transparency.verifyInclusionProof({
      leafHash: l4,
      checkpoint,
      proof,
    }).outcome;
    expect(refused.case).toBe("refusal");
    if (refused.case !== "refusal") return;
    expect(refused.value.code).toBe(TransparencyRefusalCode.HASH_MISMATCH);
    expect(refused.value.message).toBe(
      "transparency inclusion proof root does not match tree head",
    );

    const outside = transparency.createInclusionProof({
      leafHashes: pack(leaves),
      leafIndex: 7n,
    }).outcome;
    expect(outside.case).toBe("refusal");
    if (outside.case !== "refusal") return;
    expect(outside.value.code).toBe(TransparencyRefusalCode.INVALID_SHAPE);
    expect(outside.value.message).toBe(
      "transparency inclusion proof leafIndex is out of bounds",
    );
  });

  test("a consistency proof is generated and verified, and a refusal is answered in band", () => {
    const { outcome } = transparency.createConsistencyProof({
      leafHashes: pack(leaves),
      previousTreeSize: 4n,
    });
    expect(outcome.case).toBe("nodeHashes");
    if (outcome.case !== "nodeHashes") return;
    expect(hex(outcome.value)).toBe(hex(nodeHash(nodeHash(l4, l5), l6)));

    const previousCheckpoint = {
      logId: LOG_ID,
      treeSize: 4n,
      rootHash: leftFour,
    };
    const proof = {
      previousTreeSize: 4n,
      treeSize: 7n,
      nodeHashes: outcome.value,
    };
    const accepted = transparency.verifyConsistencyProof({
      previousCheckpoint,
      checkpoint,
      proof,
    });
    expect(accepted.outcome.case).toBe("accepted");

    const refused = transparency.verifyConsistencyProof({
      previousCheckpoint: { ...previousCheckpoint, logId: "another-log" },
      checkpoint,
      proof,
    }).outcome;
    expect(refused.case).toBe("refusal");
    expect(refusalCode(refused)).toBe(TransparencyRefusalCode.OBJECT_MISMATCH);

    // A proof with no nodes is still a proof, not a missing outcome.
    const whole = transparency.createConsistencyProof({
      leafHashes: pack(leaves),
      previousTreeSize: 7n,
    }).outcome;
    expect(whole.case).toBe("nodeHashes");
    expect(whole.value).toEqual(new Uint8Array());

    const beyond = transparency.createConsistencyProof({
      leafHashes: pack(leaves),
      previousTreeSize: 8n,
    }).outcome;
    expect(beyond.case).toBe("refusal");
  });

  test("tree sizes cross as whole 64-bit integers", () => {
    const largest = 2n ** 64n - 1n;
    const head = { logId: LOG_ID, treeSize: largest, rootHash: root };
    // Leaf 0 of the largest tree sits under 64 splits.
    const verify = (nodes: number) =>
      transparency.verifyInclusionProof({
        leafHash: l0,
        checkpoint: head,
        proof: {
          treeSize: largest,
          leafIndex: 0n,
          auditPath: new Uint8Array(nodes * DIGEST_BYTES),
        },
      }).outcome;
    expect(refusalCode(verify(63))).toBe(
      TransparencyRefusalCode.MISSING_DEPENDENCY,
    );
    expect(refusalCode(verify(64))).toBe(TransparencyRefusalCode.HASH_MISMATCH);
    expect(refusalCode(verify(65))).toBe(TransparencyRefusalCode.INVALID_SHAPE);

    // The empty tree is a prefix of every tree.
    const fromEmpty = transparency.verifyConsistencyProof({
      previousCheckpoint: {
        logId: LOG_ID,
        treeSize: 0n,
        rootHash: EMPTY_TREE_HASH,
      },
      checkpoint: head,
      proof: { previousTreeSize: 0n, treeSize: largest },
    });
    expect(fromEmpty.outcome.case).toBe("accepted");

    const oneOff = transparency.verifyInclusionProof({
      leafHash: l0,
      checkpoint: head,
      proof: { treeSize: largest - 1n, leafIndex: 0n },
    });
    expect(refusalCode(oneOff.outcome)).toBe(
      TransparencyRefusalCode.OBJECT_MISMATCH,
    );
  });

  test("a malformed request is an invalid argument, never a verdict", () => {
    invalidArgument(
      () => transparency.merkleRoot({ leafHashes: new Uint8Array(33) }),
      "leaf_hashes must be a whole number of 32-byte digests",
    );
    invalidArgument(
      () => transparency.merkleNodeHash({ leftHash: l0 }),
      "right_hash must be a 32-byte digest",
    );
    invalidArgument(
      () => transparency.verifyInclusionProof(),
      "leaf_hash must be a 32-byte digest",
    );
    invalidArgument(
      () => transparency.verifyInclusionProof({ leafHash: l0 }),
      "checkpoint is required",
    );
    invalidArgument(
      () => transparency.verifyInclusionProof({ leafHash: l0, checkpoint }),
      "proof is required",
    );
    invalidArgument(
      () => transparency.verifyConsistencyProof({ checkpoint }),
      "previous_checkpoint is required",
    );
  });

  test("a proof crosses with at most one node past the longest", () => {
    invalidArgument(
      () =>
        transparency.verifyInclusionProof({
          leafHash: l0,
          checkpoint,
          proof: {
            treeSize: 7n,
            leafIndex: 0n,
            auditPath: new Uint8Array(66 * DIGEST_BYTES),
          },
        }),
      "proof.audit_path must hold at most 65 digests",
    );
    invalidArgument(
      () =>
        transparency.verifyConsistencyProof({
          previousCheckpoint: { ...checkpoint, treeSize: 4n },
          checkpoint,
          proof: {
            previousTreeSize: 4n,
            treeSize: 7n,
            nodeHashes: new Uint8Array(67 * DIGEST_BYTES),
          },
        }),
      "proof.node_hashes must hold at most 66 digests",
    );
  });
});
