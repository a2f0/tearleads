import {
  createTransparencyClient,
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
  type TransparencyHashSchemeName,
  throwRefusal,
  unpackDigest,
  unpackDigests,
  wireHashScheme,
  wireIndex,
  wireLogId,
  wireSize,
} from "./transparencyWire";

/**
 * The Merkle engine of the keying transparency log, in the Rust core. Each
 * function is one RPC for a whole operation (a root, a proof, a verification),
 * never one per node. transparencyWire.ts holds the conversions.
 */

export const transparencyClient: TransparencyServiceClient =
  createTransparencyClient(defaultCoreTransport);

function wireLeafList(
  leafHashes: readonly string[],
  scheme?: TransparencyHashSchemeName,
) {
  return {
    leafHashes: packDigests(leafHashes, "transparency leaf hashes"),
    scheme: wireHashScheme(scheme),
  };
}

/** Computes `SHA-256(0x00 || leafBytes)` for RFC 6962 / RFC 9162 trees. */
export function rfc6962LeafHash(leafBytes: Uint8Array): string {
  return unpackDigest(
    transparencyClient.rfc6962LeafHash({ leafBytes }).leafHash,
  );
}

/** The root over `leafHashes`: the empty-tree hash when there are none. */
export function merkleRoot(
  leafHashes: readonly string[],
  scheme?: TransparencyHashSchemeName,
): string {
  return unpackDigest(
    transparencyClient.merkleRoot(wireLeafList(leafHashes, scheme)).rootHash,
  );
}

/** The hash of the interior node over two child hashes. */
export function merkleNodeHash(
  leftHash: string,
  rightHash: string,
  scheme?: TransparencyHashSchemeName,
): string {
  return unpackDigest(
    transparencyClient.merkleNodeHash({
      leftHash: packDigest(leftHash, "transparency node.leftHash"),
      rightHash: packDigest(rightHash, "transparency node.rightHash"),
      scheme: wireHashScheme(scheme),
    }).nodeHash,
  );
}

function unwrapProofDigests(
  outcome:
    | { readonly case: "auditPath" | "nodeHashes"; readonly value: Uint8Array }
    | {
        readonly case: "refusal";
        readonly value: Parameters<typeof throwRefusal>[0];
      }
    | { readonly case: undefined },
): string[] {
  if (outcome.case !== "auditPath" && outcome.case !== "nodeHashes") {
    throwRefusal(outcome.case === "refusal" ? outcome.value : undefined);
  }
  return unpackDigests(outcome.value);
}

function createProofNodes(
  leafHashes: readonly string[],
  index: number,
  scheme: TransparencyHashSchemeName | undefined,
  kind: "inclusion" | "consistency",
): string[] {
  const base = wireLeafList(leafHashes, scheme);
  const wireAt = wireIndex(index);
  return unwrapProofDigests(
    kind === "inclusion"
      ? transparencyClient.createInclusionProof({ ...base, leafIndex: wireAt })
          .outcome
      : transparencyClient.createConsistencyProof({
          ...base,
          previousTreeSize: wireAt,
        }).outcome,
  );
}

/** The audit path for leaf `leafIndex` of the tree over `leafHashes`. */
export function inclusionAuditPath(
  leafHashes: readonly string[],
  leafIndex: number,
  scheme?: TransparencyHashSchemeName,
): string[] {
  return createProofNodes(leafHashes, leafIndex, scheme, "inclusion");
}

/** The consistency proof from the first `previousTreeSize` leaves to all. */
export function consistencyNodeHashes(
  leafHashes: readonly string[],
  previousTreeSize: number,
  scheme?: TransparencyHashSchemeName,
): string[] {
  return createProofNodes(leafHashes, previousTreeSize, scheme, "consistency");
}

function packProofNodes(
  nodes: readonly string[],
  limit: number,
  label: string,
): Uint8Array {
  return packDigests(nodes.slice(0, limit), label);
}

/**
 * Throws the `KeyingVerificationError` the core refuses the proof with. The
 * checkpoint's log is not part of an inclusion check and does not cross.
 */
export function requireInclusion(input: {
  readonly leafHash: string;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyInclusionProof;
  readonly scheme?: TransparencyHashSchemeName | undefined;
}): void {
  const { checkpoint, leafHash, proof, scheme } = input;
  requireAccepted(
    transparencyClient.verifyInclusionProof({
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
        auditPath: packProofNodes(
          proof.auditPath,
          INCLUSION_PATH_WIRE_NODES,
          "transparency inclusion proof.auditPath",
        ),
      },
      scheme: wireHashScheme(scheme),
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
  readonly scheme?: TransparencyHashSchemeName | undefined;
}): void {
  const { checkpoint, previousCheckpoint, proof, scheme } = input;
  requireAccepted(
    transparencyClient.verifyConsistencyProof({
      previousCheckpoint: wireCheckpoint(
        previousCheckpoint,
        "previous transparency tree checkpoint",
      ),
      checkpoint: wireCheckpoint(checkpoint, "transparency tree checkpoint"),
      proof: {
        previousTreeSize: wireSize(proof.previousTreeSize),
        treeSize: wireSize(proof.treeSize),
        nodeHashes: packProofNodes(
          proof.nodeHashes,
          CONSISTENCY_PROOF_WIRE_NODES,
          "transparency consistency proof.nodeHashes",
        ),
      },
      scheme: wireHashScheme(scheme),
    }).outcome,
  );
}
