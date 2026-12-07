import {
  assertExactKeys,
  readHashArray,
  readHashString,
  readNonNegativeInteger,
  readPositiveInteger,
  readString,
  readVersion,
  runVerifier,
} from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import { requireConsistency, requireInclusion } from "./transparencyClient";
import type {
  TransparencyConsistencyProof,
  TransparencyInclusionProof,
  TransparencyTreeCheckpoint,
} from "./transparencyTypes";

/**
 * Inclusion and consistency verification for the keying transparency log.
 * Both work on tree checkpoints (log id, size, root) rather than on signed
 * tree heads, so a caller holding a verified head, a persisted checkpoint,
 * or both can check a proof without an unrelated signature or leaf;
 * `verifyTransparencyProof` composes them over signed heads.
 *
 * This module reads untyped input into checkpoints and proofs: exact keys,
 * version, integer sizes, and hash strings. The checks on a proof's merits,
 * and the RFC 9162 section 2.1.4.2 consistency walk, run in the Rust core's
 * `TransparencyService`, which refuses with the same codes in the same order.
 */

function normalizeTransparencyTreeCheckpoint(
  value: unknown,
  label: string,
): TransparencyTreeCheckpoint {
  const record = assertExactKeys(
    value,
    ["logId", "rootHash", "treeSize"],
    label,
  );

  return {
    logId: readString(record, "logId", label),
    treeSize: readNonNegativeInteger(record, "treeSize", label),
    rootHash: readHashString(record, "rootHash", label),
  };
}

export function normalizeTransparencyInclusionProof(
  value: unknown,
): TransparencyInclusionProof {
  const record = assertExactKeys(
    value,
    ["auditPath", "leafIndex", "treeSize", "version"],
    "transparency inclusion proof",
  );

  return {
    version: readVersion(record, "transparency inclusion proof"),
    treeSize: readPositiveInteger(
      record,
      "treeSize",
      "transparency inclusion proof",
    ),
    leafIndex: readNonNegativeInteger(
      record,
      "leafIndex",
      "transparency inclusion proof",
    ),
    auditPath: readHashArray(
      record.auditPath,
      "transparency inclusion proof.auditPath",
    ),
  };
}

export function normalizeTransparencyConsistencyProof(
  value: unknown,
): TransparencyConsistencyProof {
  const record = assertExactKeys(
    value,
    ["nodeHashes", "previousTreeSize", "treeSize", "version"],
    "transparency consistency proof",
  );

  return {
    version: readVersion(record, "transparency consistency proof"),
    previousTreeSize: readNonNegativeInteger(
      record,
      "previousTreeSize",
      "transparency consistency proof",
    ),
    treeSize: readNonNegativeInteger(
      record,
      "treeSize",
      "transparency consistency proof",
    ),
    nodeHashes: readHashArray(
      record.nodeHashes,
      "transparency consistency proof.nodeHashes",
    ),
  };
}

export interface VerifyTransparencyInclusionProofInput {
  readonly leafHash: string;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyInclusionProof;
}

/** Throws the verification error; callers wrap it in `runVerifier`. */
export async function assertTransparencyInclusion(
  input: VerifyTransparencyInclusionProofInput,
): Promise<void> {
  requireInclusion(input);
}

/**
 * Standalone inclusion check against a checkpoint the caller already trusts.
 * Returns the normalized checkpoint the leaf is included in.
 */
export async function verifyTransparencyInclusionProof(
  input: VerifyTransparencyInclusionProofInput,
): Promise<KeyingVerificationResult<TransparencyTreeCheckpoint>> {
  return runVerifier(async () => {
    const checkpoint = normalizeTransparencyTreeCheckpoint(
      input.checkpoint,
      "transparency tree checkpoint",
    );
    await assertTransparencyInclusion({
      leafHash: readHashString(
        { leafHash: input.leafHash },
        "leafHash",
        "transparency inclusion",
      ),
      checkpoint,
      proof: normalizeTransparencyInclusionProof(input.proof),
    });
    return checkpoint;
  });
}

export interface VerifyTransparencyConsistencyProofInput {
  readonly previousCheckpoint: TransparencyTreeCheckpoint;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyConsistencyProof;
}

/** Throws the verification error; callers wrap it in `runVerifier`. */
export async function assertTransparencyConsistency(
  input: VerifyTransparencyConsistencyProofInput,
): Promise<void> {
  requireConsistency(input);
}

/**
 * Standalone append-only check between two checkpoints of one log, with no
 * leaf, inclusion proof, or signature involved. Returns the normalized newer
 * checkpoint the previous one is a prefix of.
 */
export async function verifyTransparencyConsistencyProof(
  input: VerifyTransparencyConsistencyProofInput,
): Promise<KeyingVerificationResult<TransparencyTreeCheckpoint>> {
  return runVerifier(async () => {
    const checkpoint = normalizeTransparencyTreeCheckpoint(
      input.checkpoint,
      "transparency tree checkpoint",
    );
    await assertTransparencyConsistency({
      previousCheckpoint: normalizeTransparencyTreeCheckpoint(
        input.previousCheckpoint,
        "previous transparency tree checkpoint",
      ),
      checkpoint,
      proof: normalizeTransparencyConsistencyProof(input.proof),
    });
    return checkpoint;
  });
}
