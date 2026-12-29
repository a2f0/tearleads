import { readHashArray } from "../core/shared";
import {
  consistencyNodeHashes,
  inclusionAuditPath,
  merkleNodeHash,
  merkleRoot,
  rfc6962LeafHash,
} from "./transparencyClient";
import type {
  TransparencyConsistencyProof,
  TransparencyInclusionProof,
} from "./transparencyTypes";
import {
  type TransparencyHashSchemeName,
  wireWellFormedString,
} from "./transparencyWire";

const textEncoder = new TextEncoder();

/**
 * Merkle roots and proof generation for the keying transparency log. Supports
 * both canonical-JSON trees (`principal_history_index_nodes`, default) and
 * RFC 6962 / RFC 9162 binary trees (`scheme: "rfc6962_binary"`).
 *
 * The engine is the Rust core's `TransparencyService`. This module checks
 * that each hash it is given is one, and shapes the result. Verification
 * lives in transparencyProofs.ts.
 */

export async function computeRfc6962LeafHash(
  leaf: Uint8Array | string,
): Promise<string> {
  const bytes =
    typeof leaf === "string"
      ? textEncoder.encode(wireWellFormedString(leaf, "transparency leaf"))
      : leaf;
  return rfc6962LeafHash(bytes);
}

export async function computeTransparencyNodeHash(
  leftHash: string,
  rightHash: string,
  scheme?: TransparencyHashSchemeName,
): Promise<string> {
  return merkleNodeHash(leftHash, rightHash, scheme);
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
  scheme?: TransparencyHashSchemeName,
): Promise<string> {
  return merkleRoot(normalizeLeafHashes(leafHashes), scheme);
}

export async function createTransparencyInclusionProof(
  leafHashes: readonly string[],
  leafIndex: number,
  scheme?: TransparencyHashSchemeName,
): Promise<TransparencyInclusionProof> {
  const leaves = normalizeLeafHashes(leafHashes);
  const auditPath = inclusionAuditPath(leaves, leafIndex, scheme);
  return { version: 1, treeSize: leaves.length, leafIndex, auditPath };
}

export async function createTransparencyConsistencyProof(
  leafHashes: readonly string[],
  previousTreeSize: number,
  scheme?: TransparencyHashSchemeName,
): Promise<TransparencyConsistencyProof> {
  const leaves = normalizeLeafHashes(leafHashes);
  const nodeHashes = consistencyNodeHashes(leaves, previousTreeSize, scheme);
  return {
    version: 1,
    previousTreeSize,
    treeSize: leaves.length,
    nodeHashes,
  };
}
