import {
  TransparencyHashScheme,
  TransparencyRefusalCode,
} from "@tearleads/core";
import { bytesToHex } from "../../primitives/hex";
import { throwVerification } from "../core/shared";
import {
  type KeyingVerificationCode,
  KeyingVerificationError,
} from "../core/verificationError";

/**
 * What crosses between this package and the Rust core's `TransparencyService`,
 * and how each side's form becomes the other's. Nothing here calls the core.
 *
 * Hashes are lowercase hexadecimal on this side and raw bytes on the wire, a
 * list of them concatenated. Tree sizes and indexes are JavaScript numbers on
 * this side and unsigned 64-bit integers on the wire. A response the core
 * could not have meant (no outcome, an unknown refusal code, a digest of the
 * wrong length) is thrown, never read as acceptance.
 */

const DIGEST_BYTES = 32;
const DIGEST_HEX_LENGTH = DIGEST_BYTES * 2;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/** Merkle tree hash framing supported by `TransparencyService`. */
export type TransparencyHashSchemeName = "canonical_json" | "rfc6962_binary";

export function wireHashScheme(
  scheme?: TransparencyHashSchemeName,
): TransparencyHashScheme {
  if (scheme === undefined || scheme === "canonical_json") {
    return TransparencyHashScheme.CANONICAL_JSON;
  }
  if (scheme === "rfc6962_binary") {
    return TransparencyHashScheme.RFC6962_BINARY;
  }
  throwVerification(
    "invalid_shape",
    `unsupported transparency hash scheme: ${String(scheme)}`,
  );
}

/**
 * One more than the longest proof any tree has. A longer proof is refused as
 * having extra nodes whatever they are, so the nodes past these never cross:
 * a hostile proof cannot grow the core's memory.
 */
export const INCLUSION_PATH_WIRE_NODES = 65;
export const CONSISTENCY_PROOF_WIRE_NODES = 66;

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
export function packDigests(
  hashes: readonly string[],
  label: string,
): Uint8Array {
  const packed = new Uint8Array(hashes.length * DIGEST_BYTES);
  for (let index = 0; index < hashes.length; index += 1) {
    if (!writeDigest(packed, index * DIGEST_BYTES, hashes[index])) {
      refuseHash(`${label}[${index}]`);
    }
  }
  return packed;
}

export function packDigest(hash: string, label: string): Uint8Array {
  const packed = new Uint8Array(DIGEST_BYTES);
  if (!writeDigest(packed, 0, hash)) {
    refuseHash(label);
  }
  return packed;
}

export function unpackDigests(packed: Uint8Array): string[] {
  if (packed.byteLength % DIGEST_BYTES !== 0) {
    throw new Error("transparency core returned a malformed digest list");
  }
  const hashes: string[] = [];
  for (let offset = 0; offset < packed.byteLength; offset += DIGEST_BYTES) {
    hashes.push(bytesToHex(packed.subarray(offset, offset + DIGEST_BYTES)));
  }
  return hashes;
}

export function unpackDigest(digest: Uint8Array): string {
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
export function wireSize(value: number): bigint {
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
export function wireIndex(value: number): bigint {
  return isWireUint(value) ? BigInt(value) : BEYOND_ANY_TREE;
}

/**
 * A UTF-8 string as the wire carries it. Protobuf text is UTF-8, which has no
 * form for a lone surrogate; refuse lone surrogates before crossing.
 */
export function wireWellFormedString(value: string, label: string): string {
  if (typeof value !== "string" || !value.isWellFormed()) {
    throwVerification("invalid_shape", `${label} must be well-formed Unicode`);
  }
  return value;
}

/**
 * A log id as the wire carries it. Protobuf text is UTF-8, which has no form
 * for a lone surrogate: two ids that differ only in one would cross as the
 * same text and be taken for one log. Such an id is refused here.
 */
export function wireLogId(logId: string, label: string): string {
  return wireWellFormedString(logId, `${label}.logId`);
}

export function wireSafeNonNegativeInteger(
  value: number,
  label: string,
): bigint {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throwVerification(
      "invalid_shape",
      `${label} must be a safe non-negative integer`,
    );
  }
  return BigInt(value);
}

export function unpackSafeNonNegativeInteger(
  value: bigint,
  label: string,
): number {
  if (value < 0n || value > MAX_SAFE_INTEGER_BIGINT) {
    throw new Error(`transparency core returned an out-of-range ${label}`);
  }
  return Number(value);
}

export function wireFixedBytes(
  value: Uint8Array,
  expectedLength: number,
  label: string,
): Uint8Array {
  if (!(value instanceof Uint8Array) || value.byteLength !== expectedLength) {
    throwVerification(
      "invalid_shape",
      `${label} must be a ${expectedLength}-byte Uint8Array`,
    );
  }
  return value;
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
export function throwRefusal(refusal: Refusal | undefined): never {
  if (refusal === undefined) {
    throw new Error("transparency core returned no outcome");
  }
  throw new KeyingVerificationError(refusalCode(refusal.code), refusal.message);
}

/**
 * Returns only for an acceptance. A refusal is thrown as its
 * `KeyingVerificationError`, and a response with no outcome as a failure.
 */
export function requireAccepted(
  outcome:
    | { readonly case: "accepted" }
    | { readonly case: "refusal"; readonly value: Refusal }
    | { readonly case: undefined },
): void {
  if (outcome.case !== "accepted") {
    throwRefusal(outcome.case === "refusal" ? outcome.value : undefined);
  }
}
