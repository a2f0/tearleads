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
import type { TransparencyHashSchemeName } from "./transparencyWire";

/**
 * Inclusion and consistency verification for canonical-JSON
 * (`principal_history_index_nodes`, default) and RFC 6962 / RFC 9162 binary
 * (`scheme: "rfc6962_binary"`) Merkle trees. Both work on tree checkpoints
 * (log id, size, root) rather than signed tree heads.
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

function readProofRecord<const Keys extends readonly string[]>(
  value: unknown,
  keys: Keys,
  label: string,
) {
  const record = assertExactKeys(value, [...keys, "version"], label);
  const version = readVersion(
    { version: Object.getOwnPropertyDescriptor(record, "version")?.value },
    label,
  );
  return { record, version };
}

function normalizeTransparencyInclusionProof(
  value: unknown,
): TransparencyInclusionProof {
  const label = "transparency inclusion proof";
  const { record, version } = readProofRecord(
    value,
    ["auditPath", "leafIndex", "treeSize"],
    label,
  );
  return {
    version,
    treeSize: readPositiveInteger(record, "treeSize", label),
    leafIndex: readNonNegativeInteger(record, "leafIndex", label),
    auditPath: readHashArray(record.auditPath, `${label}.auditPath`),
  };
}

function normalizeTransparencyConsistencyProof(
  value: unknown,
): TransparencyConsistencyProof {
  const label = "transparency consistency proof";
  const { record, version } = readProofRecord(
    value,
    ["nodeHashes", "previousTreeSize", "treeSize"],
    label,
  );
  return {
    version,
    previousTreeSize: readNonNegativeInteger(record, "previousTreeSize", label),
    treeSize: readNonNegativeInteger(record, "treeSize", label),
    nodeHashes: readHashArray(record.nodeHashes, `${label}.nodeHashes`),
  };
}

function verifyAgainstCheckpoint(
  rawCheckpoint: unknown,
  check: (checkpoint: TransparencyTreeCheckpoint) => Promise<void>,
): Promise<KeyingVerificationResult<TransparencyTreeCheckpoint>> {
  return runVerifier(async () => {
    const checkpoint = normalizeTransparencyTreeCheckpoint(
      rawCheckpoint,
      "transparency tree checkpoint",
    );
    await check(checkpoint);
    return checkpoint;
  });
}

export interface VerifyTransparencyInclusionProofInput {
  readonly leafHash: string;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyInclusionProof;
  readonly scheme?: TransparencyHashSchemeName | undefined;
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
  return verifyAgainstCheckpoint(input.checkpoint, (checkpoint) =>
    assertTransparencyInclusion({
      leafHash: readHashString(
        { leafHash: input.leafHash },
        "leafHash",
        "transparency inclusion",
      ),
      checkpoint,
      proof: normalizeTransparencyInclusionProof(input.proof),
      scheme: input.scheme,
    }),
  );
}

export interface VerifyTransparencyConsistencyProofInput {
  readonly previousCheckpoint: TransparencyTreeCheckpoint;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyConsistencyProof;
  readonly scheme?: TransparencyHashSchemeName | undefined;
}

/**
 * Standalone append-only check between two checkpoints of one log, with no
 * leaf, inclusion proof, or signature involved. Returns the normalized newer
 * checkpoint the previous one is a prefix of.
 */
export async function verifyTransparencyConsistencyProof(
  input: VerifyTransparencyConsistencyProofInput,
): Promise<KeyingVerificationResult<TransparencyTreeCheckpoint>> {
  return verifyAgainstCheckpoint(input.checkpoint, async (checkpoint) => {
    requireConsistency({
      previousCheckpoint: normalizeTransparencyTreeCheckpoint(
        input.previousCheckpoint,
        "previous transparency tree checkpoint",
      ),
      checkpoint,
      proof: normalizeTransparencyConsistencyProof(input.proof),
      scheme: input.scheme,
    });
  });
}
