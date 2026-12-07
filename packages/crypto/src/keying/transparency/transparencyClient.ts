import {
  createTransparencyServiceClient,
  TransparencyRefusalCode,
  type TransparencyServiceClient,
} from "@tearleads/core";
import { defaultCoreTransport } from "@tearleads/core/wasm";
import { bytesToHex } from "../../primitives/hex";
import { throwVerification } from "../core/shared";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "../core/verificationError";
import type {
  TransparencyConsistencyProof,
  TransparencyInclusionProof,
  TransparencyTreeCheckpoint,
} from "./transparencyTypes";

/**
 * The Merkle engine of the keying transparency log, in the Rust core. Each
 * function is one RPC for a whole operation (a root, a proof, a verification),
 * never one per node.
 *
 * Hashes are lowercase hexadecimal on this side and raw bytes on the wire, a
 * list of them concatenated. Tree sizes and indexes are JavaScript numbers on
 * this side and unsigned 64-bit integers on the wire.
 */

const client: TransparencyServiceClient =
  createTransparencyServiceClient(defaultCoreTransport);

const DIGEST_BYTES = 32;
const DIGEST_HEX_LENGTH = DIGEST_BYTES * 2;

/**
 * One more than the longest proof any tree has. A longer proof is refused as
 * having extra nodes whatever they are, so the nodes past these never cross:
 * a hostile proof cannot grow the core's memory.
 */
const INCLUSION_PATH_WIRE_NODES = 65;
const CONSISTENCY_PROOF_WIRE_NODES = 66;

const UINT64_LIMIT = 2 ** 64;
/** No tree holds this many leaves, so the core refuses it as out of bounds. */
const BEYOND_ANY_TREE = 2n ** 64n - 1n;

/** The value of a lowercase hexadecimal digit, or -1 for anything else. */
function hexDigitValue(code: number): number {
  if (code >= 48 && code <= 57) {
    return code - 48;
  }

  return code >= 97 && code <= 102 ? code - 87 : -1;
}

/**
 * Writes `hash` as 32 raw bytes at `offset`. False, with nothing to rely on
 * written, unless it is exactly 64 lowercase hexadecimal characters.
 */
function writeDigest(
  packed: Uint8Array,
  offset: number,
  hash: string | undefined,
): boolean {
  if (typeof hash !== "string" || hash.length !== DIGEST_HEX_LENGTH) {
    return false;
  }
  for (let at = 0; at < DIGEST_HEX_LENGTH; at += 2) {
    const high = hexDigitValue(hash.charCodeAt(at));
    const low = hexDigitValue(hash.charCodeAt(at + 1));
    if (high < 0 || low < 0) {
      return false;
    }
    packed[offset + at / 2] = (high << 4) | low;
  }
  return true;
}

function refuseHash(label: string): never {
  throwVerification(
    "hash_mismatch",
    `${label} must be a 64-character lowercase hex hash`,
  );
}

/** Concatenates hashes as raw bytes; `label` names the list in a refusal. */
function packDigests(hashes: readonly string[], label: string): Uint8Array {
  const packed = new Uint8Array(hashes.length * DIGEST_BYTES);
  for (let index = 0; index < hashes.length; index += 1) {
    if (!writeDigest(packed, index * DIGEST_BYTES, hashes[index])) {
      refuseHash(`${label}[${index}]`);
    }
  }
  return packed;
}

function packDigest(hash: string, label: string): Uint8Array {
  const packed = new Uint8Array(DIGEST_BYTES);
  if (!writeDigest(packed, 0, hash)) {
    refuseHash(label);
  }
  return packed;
}

function unpackDigests(packed: Uint8Array): string[] {
  if (packed.byteLength % DIGEST_BYTES !== 0) {
    throw new Error("transparency core returned a malformed digest list");
  }
  const hashes: string[] = [];
  for (let offset = 0; offset < packed.byteLength; offset += DIGEST_BYTES) {
    hashes.push(bytesToHex(packed.subarray(offset, offset + DIGEST_BYTES)));
  }
  return hashes;
}

function unpackDigest(digest: Uint8Array): string {
  if (digest.byteLength !== DIGEST_BYTES) {
    throw new Error("transparency core returned a malformed digest");
  }
  return bytesToHex(digest);
}

function isWireUint(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value < UINT64_LIMIT;
}

/**
 * A checkpoint's or a proof's tree size or leaf index as the wire carries it.
 * One of 2^64 or above cannot cross. It is refused here rather than clamped:
 * two such sizes must never reach the core as one equal value.
 */
function wireSize(value: number): bigint {
  if (!isWireUint(value)) {
    throwVerification(
      "invalid_shape",
      "transparency tree size or leaf index exceeds 64 bits",
    );
  }
  return BigInt(value);
}

/**
 * A caller's index into the leaves it passed. A number the wire cannot carry
 * (negative, fractional, not a number, 2^64 or above) is out of bounds for
 * every tree, so it crosses as a value the core refuses the same way.
 */
function wireIndex(value: number): bigint {
  return isWireUint(value) ? BigInt(value) : BEYOND_ANY_TREE;
}

function wireCheckpoint(checkpoint: TransparencyTreeCheckpoint, label: string) {
  return {
    logId: checkpoint.logId,
    treeSize: wireSize(checkpoint.treeSize),
    rootHash: packDigest(checkpoint.rootHash, `${label}.rootHash`),
  };
}

/**
 * The keying verification code a core refusal is reported as. The one place
 * the service's refusal codes meet `KeyingVerificationCode`.
 */
function refusalCode(code: TransparencyRefusalCode): KeyingVerificationCode {
  switch (code) {
    case TransparencyRefusalCode.EQUIVOCATION:
      return "equivocation";
    case TransparencyRefusalCode.HASH_MISMATCH:
      return "hash_mismatch";
    case TransparencyRefusalCode.INVALID_SHAPE:
      return "invalid_shape";
    case TransparencyRefusalCode.MISSING_DEPENDENCY:
      return "missing_dependency";
    case TransparencyRefusalCode.OBJECT_MISMATCH:
      return "object_mismatch";
    case TransparencyRefusalCode.ROLLBACK:
      return "rollback";
    default:
      throw new Error("transparency core refused without a known code");
  }
}

interface Refusal {
  readonly code: TransparencyRefusalCode;
  readonly message: string;
}

/** Throws the refusal, or fails closed when the core returned no outcome. */
function throwRefusal(refusal: Refusal | undefined): never {
  if (refusal === undefined) {
    throw new Error("transparency core returned no outcome");
  }
  throw new KeyingVerificationError(refusalCode(refusal.code), refusal.message);
}

/** Accepted means the flag and no refusal; anything else is thrown. */
function requireAccepted(verdict: {
  readonly accepted: boolean;
  readonly refusal?: Refusal | undefined;
}): void {
  if (!verdict.accepted || verdict.refusal !== undefined) {
    throwRefusal(verdict.refusal);
  }
}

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

/** Throws the `KeyingVerificationError` the core refuses the proof with. */
export function requireInclusion(input: {
  readonly leafHash: string;
  readonly checkpoint: TransparencyTreeCheckpoint;
  readonly proof: TransparencyInclusionProof;
}): void {
  const { checkpoint, leafHash, proof } = input;
  requireAccepted(
    client.verifyInclusionProof({
      leafHash: packDigest(leafHash, "transparency inclusion.leafHash"),
      checkpoint: wireCheckpoint(checkpoint, "transparency tree checkpoint"),
      proof: {
        treeSize: wireSize(proof.treeSize),
        leafIndex: wireSize(proof.leafIndex),
        auditPath: packDigests(
          proof.auditPath.slice(0, INCLUSION_PATH_WIRE_NODES),
          "transparency inclusion proof.auditPath",
        ),
      },
    }),
  );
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
    }),
  );
}
