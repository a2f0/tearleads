import { readHashArray } from "../core/shared";
import {
  consistencyNodeHashes,
  inclusionAuditPath,
  merkleNodeHash,
  merkleRoot,
} from "./transparencyClient";
import type {
  TransparencyConsistencyProof,
  TransparencyInclusionProof,
} from "./transparencyTypes";

/**
 * Merkle roots and proof generation for the keying transparency log. The
 * tree is the RFC 6962 shape (each node splits at the largest power of two
 * below its size) over Tearleads domain-separated hashes, so the proofs are
 * structurally equivalent to RFC 6962 proofs but not byte-compatible with
 * them.
 *
 * The engine is the Rust core's `TransparencyService`. This module checks
 * that each hash it is given is one, and shapes the result. Verification
 * lives in transparencyProofs.ts.
 */

export async function computeTransparencyNodeHash(
  leftHash: string,
  rightHash: string,
): Promise<string> {
  return merkleNodeHash(leftHash, rightHash);
}

/**
 * Where a tree of `value` leaves splits. Callers that walk stored nodes one
 * level at a time need only this arithmetic, not a hash, so it stays here.
 */
export function largestPowerOfTwoLessThan(value: number): number {
  let power = 1;

  while (power * 2 < value) {
    power *= 2;
  }

  return power;
}

function normalizeLeafHashes(leafHashes: readonly string[]): string[] {
  return readHashArray(leafHashes, "transparency leaf hashes");
}

export async function computeTransparencyMerkleRoot(
  leafHashes: readonly string[],
): Promise<string> {
  return merkleRoot(normalizeLeafHashes(leafHashes));
}

export async function createTransparencyInclusionProof(
  leafHashes: readonly string[],
  leafIndex: number,
): Promise<TransparencyInclusionProof> {
  const normalizedLeafHashes = normalizeLeafHashes(leafHashes);

  return {
    version: 1,
    treeSize: normalizedLeafHashes.length,
    leafIndex,
    auditPath: inclusionAuditPath(normalizedLeafHashes, leafIndex),
  };
}

export async function createTransparencyConsistencyProof(
  leafHashes: readonly string[],
  previousTreeSize: number,
): Promise<TransparencyConsistencyProof> {
  const normalizedLeafHashes = normalizeLeafHashes(leafHashes);

  return {
    version: 1,
    previousTreeSize,
    treeSize: normalizedLeafHashes.length,
    nodeHashes: consistencyNodeHashes(normalizedLeafHashes, previousTreeSize),
  };
}
