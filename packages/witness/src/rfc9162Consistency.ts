import { createHash } from "node:crypto";

/** RFC 6962 / RFC 9162 empty-tree hash: `SHA-256("")`. */
export const RFC6962_EMPTY_TREE_HASH_HEX =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const RFC6962_NODE_PREFIX = Buffer.from([0x01]);
const DIGEST_BYTE_LENGTH = 32;
const MAX_CONSISTENCY_PROOF_NODES = 63;

export interface ConsistencyProofInput {
  readonly firstRoot: Uint8Array;
  readonly firstTreeSize: number;
  readonly proofNodes: readonly Uint8Array[];
  readonly secondRoot: Uint8Array;
  readonly secondTreeSize: number;
}

export type ConsistencyCheckResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < left.byteLength; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return diff === 0;
}

function rfc6962NodeHash(left: Uint8Array, right: Uint8Array): Uint8Array {
  return new Uint8Array(
    createHash("sha256")
      .update(RFC6962_NODE_PREFIX)
      .update(left)
      .update(right)
      .digest(),
  );
}

function validateConsistencyShape(
  input: ConsistencyProofInput,
): ConsistencyCheckResult | null {
  const { firstRoot, firstTreeSize, proofNodes, secondRoot, secondTreeSize } =
    input;
  const sizesValid =
    Number.isSafeInteger(firstTreeSize) &&
    Number.isSafeInteger(secondTreeSize) &&
    firstTreeSize >= 0 &&
    secondTreeSize >= 0;
  if (!sizesValid) {
    return { ok: false, reason: "tree sizes must be non-negative integers" };
  }
  const rootsValid =
    firstRoot.byteLength === DIGEST_BYTE_LENGTH &&
    secondRoot.byteLength === DIGEST_BYTE_LENGTH;
  if (!rootsValid) {
    return { ok: false, reason: "root hashes must be 32 bytes" };
  }
  if (proofNodes.length > MAX_CONSISTENCY_PROOF_NODES) {
    return { ok: false, reason: "consistency proof exceeds 63 nodes" };
  }
  if (proofNodes.some((node) => node.byteLength !== DIGEST_BYTE_LENGTH)) {
    return { ok: false, reason: "consistency proof node must be 32 bytes" };
  }
  if (firstTreeSize > secondTreeSize) {
    return { ok: false, reason: "tree size rollback refused" };
  }
  return null;
}

function settleTrivialConsistency(
  input: ConsistencyProofInput,
): ConsistencyCheckResult | null {
  const { firstRoot, firstTreeSize, proofNodes, secondRoot, secondTreeSize } =
    input;
  const emptyRoot = new Uint8Array(
    Buffer.from(RFC6962_EMPTY_TREE_HASH_HEX, "hex"),
  );
  if (firstTreeSize === 0 && !bytesEqual(firstRoot, emptyRoot)) {
    return { ok: false, reason: "empty previous tree root hash is invalid" };
  }
  if (secondTreeSize === 0 && !bytesEqual(secondRoot, emptyRoot)) {
    return { ok: false, reason: "empty current tree root hash is invalid" };
  }
  if (firstTreeSize === 0) {
    return proofNodes.length === 0
      ? { ok: true }
      : { ok: false, reason: "proof from empty tree must be empty" };
  }
  if (firstTreeSize === secondTreeSize) {
    if (proofNodes.length !== 0) {
      return { ok: false, reason: "same-size consistency proof must be empty" };
    }
    return bytesEqual(firstRoot, secondRoot)
      ? { ok: true }
      : { ok: false, reason: "conflicting root hash at equal tree size" };
  }
  return null;
}

function shiftWhile(
  first: bigint,
  second: bigint,
  predicate: (value: bigint) => boolean,
): readonly [bigint, bigint] {
  let f = first;
  let s = second;
  while (predicate(f)) {
    f >>= 1n;
    s >>= 1n;
  }
  return [f, s];
}

function walkConsistencyProof(
  firstTreeSize: number,
  secondTreeSize: number,
  firstRoot: Uint8Array,
  proofNodes: readonly Uint8Array[],
):
  | {
      readonly currentRoot: Uint8Array;
      readonly ok: true;
      readonly previousRoot: Uint8Array;
    }
  | { readonly ok: false; readonly reason: string } {
  let [first, second] = shiftWhile(
    BigInt(firstTreeSize - 1),
    BigInt(secondTreeSize - 1),
    (value) => (value & 1n) === 1n,
  );

  const seed = first === 0n ? firstRoot : proofNodes[0];
  if (seed === undefined) {
    return { ok: false, reason: "consistency proof is missing initial node" };
  }
  const remainingNodes = first === 0n ? proofNodes : proofNodes.slice(1);

  let previousRoot = seed;
  let currentRoot = seed;
  for (const node of remainingNodes) {
    if (second === 0n) {
      return { ok: false, reason: "consistency proof has extra nodes" };
    }
    if ((first & 1n) === 1n || first === second) {
      previousRoot = rfc6962NodeHash(node, previousRoot);
      currentRoot = rfc6962NodeHash(node, currentRoot);
      [first, second] = shiftWhile(
        first,
        second,
        (value) => (value & 1n) === 0n && value !== 0n,
      );
    } else {
      currentRoot = rfc6962NodeHash(currentRoot, node);
    }
    first >>= 1n;
    second >>= 1n;
  }

  if (second !== 0n) {
    return { ok: false, reason: "consistency proof is missing trailing nodes" };
  }
  return { currentRoot, ok: true, previousRoot };
}

/**
 * Verifies an RFC 9162 section 2.1.4.2 consistency proof over RFC 6962 binary
 * Merkle hashing (`SHA-256(0x01 || left || right)`).
 *
 * Matches the Lean-verified consistency walk in `tearleads-core`, including
 * the `first == second` branch required for proofs such as tree size 5 -> 6.
 */
export function verifyRfc9162ConsistencyProof(
  input: ConsistencyProofInput,
): ConsistencyCheckResult {
  const shapeError = validateConsistencyShape(input);
  if (shapeError !== null) {
    return shapeError;
  }
  const trivial = settleTrivialConsistency(input);
  if (trivial !== null) {
    return trivial;
  }
  const walked = walkConsistencyProof(
    input.firstTreeSize,
    input.secondTreeSize,
    input.firstRoot,
    input.proofNodes,
  );
  if (!walked.ok) {
    return walked;
  }
  if (!bytesEqual(walked.previousRoot, input.firstRoot)) {
    return {
      ok: false,
      reason: "consistency proof does not reconstruct previous root",
    };
  }
  if (!bytesEqual(walked.currentRoot, input.secondRoot)) {
    return {
      ok: false,
      reason: "consistency proof does not reconstruct current root",
    };
  }
  return { ok: true };
}
