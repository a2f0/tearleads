import {
  createTransparencyServiceClient,
  type TransparencyServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import type {
  TransparencyConsistencyProof,
  TransparencyInclusionProof,
  TransparencyTreeCheckpoint,
} from "./transparencyTypes";
import {
  CONSISTENCY_PROOF_WIRE_NODES,
  INCLUSION_PATH_WIRE_NODES,
  packDigest,
  packDigests,
  requireAccepted,
  throwRefusal,
  unpackDigest,
  unpackDigests,
  wireIndex,
  wireLogId,
  wireSize,
} from "./transparencyWire";

/**
 * The Merkle engine of the keying transparency log, in the Rust core. Each
 * function is one RPC for a whole operation (a root, a proof, a verification),
 * never one per node. transparencyWire.ts holds the conversions.
 */

const client: TransparencyServiceClient =
  createTransparencyServiceClient(defaultCoreTransport);

/** The root over `leafHashes`: the empty-tree hash when there are none. */
export function merkleRoot(leafHashes: readonly string[]): string {
  return unpackDigest(
    client.merkleRoot({
      leafHashes: packDigests(leafHashes, "transparency leaf hashes"),
    }).rootHash,
  );
}

/** The hash of the interior node over two child hashes. */
export function merkleNodeHash(leftHash: string, rightHash: string): string {
  return unpackDigest(
    client.merkleNodeHash({
      leftHash: packDigest(leftHash, "transparency node.leftHash"),
      rightHash: packDigest(rightHash, "transparency node.rightHash"),
    }).nodeHash,
  );
}

/** The audit path for leaf `leafIndex` of the tree over `leafHashes`. */
export function inclusionAuditPath(
  leafHashes: readonly string[],
  leafIndex: number,
): string[] {
  const { outcome } = client.createInclusionProof({
    leafHashes: packDigests(leafHashes, "transparency leaf hashes"),
    leafIndex: wireIndex(leafIndex),
  });
  if (outcome.case !== "auditPath") {
    throwRefusal(outcome.value);
  }
  return unpackDigests(outcome.value);
}

/** The consistency proof from the first `previousTreeSize` leaves to all. */
export function consistencyNodeHashes(
  leafHashes: readonly string[],
  previousTreeSize: number,
): string[] {
  const { outcome } = client.createConsistencyProof({
    leafHashes: packDigests(leafHashes, "transparency leaf hashes"),
    previousTreeSize: wireIndex(previousTreeSize),
  });
  if (outcome.case !== "nodeHashes") {
    throwRefusal(outcome.value);
  }
  return unpackDigests(outcome.value);
}

/**
 * Throws the `KeyingVerificationError` the core refuses the proof with. The
 * checkpoint's log is not part of an inclusion check and does not cross.
 */
export function requireInclusion(input: {
  readonly leafHash: string;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyInclusionProof;
}): void {
  const { checkpoint, leafHash, proof } = input;
  requireAccepted(
    client.verifyInclusionProof({
      leafHash: packDigest(leafHash, "transparency inclusion.leafHash"),
      checkpoint: {
        treeSize: wireSize(checkpoint.treeSize),
        rootHash: packDigest(
          checkpoint.rootHash,
          "transparency tree checkpoint.rootHash",
        ),
      },
      proof: {
        treeSize: wireSize(proof.treeSize),
        leafIndex: wireSize(proof.leafIndex),
        auditPath: packDigests(
          proof.auditPath.slice(0, INCLUSION_PATH_WIRE_NODES),
          "transparency inclusion proof.auditPath",
        ),
      },
    }).outcome,
  );
}

function wireCheckpoint(checkpoint: TransparencyTreeCheckpoint, label: string) {
  return {
    logId: wireLogId(checkpoint.logId, label),
    treeSize: wireSize(checkpoint.treeSize),
    rootHash: packDigest(checkpoint.rootHash, `${label}.rootHash`),
  };
}

/** Throws the `KeyingVerificationError` the core refuses the proof with. */
export function requireConsistency(input: {
  readonly previousCheckpoint: TransparencyTreeCheckpoint;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyConsistencyProof;
}): void {
  const { checkpoint, previousCheckpoint, proof } = input;
  requireAccepted(
    client.verifyConsistencyProof({
      previousCheckpoint: wireCheckpoint(
        previousCheckpoint,
        "previous transparency tree checkpoint",
      ),
      checkpoint: wireCheckpoint(checkpoint, "transparency tree checkpoint"),
      proof: {
        previousTreeSize: wireSize(proof.previousTreeSize),
        treeSize: wireSize(proof.treeSize),
        nodeHashes: packDigests(
          proof.nodeHashes.slice(0, CONSISTENCY_PROOF_WIRE_NODES),
          "transparency consistency proof.nodeHashes",
        ),
      },
    }).outcome,
  );
}
