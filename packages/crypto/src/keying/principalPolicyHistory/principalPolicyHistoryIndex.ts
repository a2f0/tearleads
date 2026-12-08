import { encodeArtifactJson } from "../core/artifactJson";
import { digestHex, recordArtifactBound } from "../core/coreKeying";
import { throwCoreRefusal } from "../core/coreRefusal";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { readHashString, throwVerification } from "../core/shared";
import { isObject } from "../principalPolicy/principalPolicyStateCrossing";
import type { PrincipalPolicySignedState } from "../principalPolicy/principalPolicyTypes";
import type { TransparencyInclusionProof } from "../transparency/transparencyTypes";
import {
  packDigest,
  packDigests,
  unpackDigest,
  unpackDigests,
} from "../transparency/transparencyWire";

/** Content-addressed, untrusted proof material; the verified root is authority. */
export interface PrincipalHistoryIndexNode {
  readonly hash: string;
  readonly leftHash: string;
  readonly rightHash: string;
}

export type PrincipalHistoryIndexFrontier = readonly (string | null)[];

const LEAF_BOUND = recordArtifactBound("principal history leaf");
const WALK_BOUND = recordArtifactBound("principal history proof");

export function normalizePrincipalHistoryIndexFrontier(
  value: unknown,
  size: number,
): (string | null)[] {
  if (
    !Number.isSafeInteger(size) ||
    size < 0 ||
    !Array.isArray(value) ||
    value.length > 53
  )
    throwVerification(
      "invalid_shape",
      "invalid principal history index frontier",
    );
  const frontier: (string | null)[] = [];
  let remaining = size;
  for (const item of value) {
    if (
      remaining === 0 ||
      (remaining % 2 === 0 ? item !== null : item === null)
    )
      throwVerification(
        "invalid_shape",
        "principal history frontier does not match its size",
      );
    frontier.push(
      item === null
        ? null
        : readHashString({ hash: item }, "hash", "principal history frontier"),
    );
    remaining = Math.floor(remaining / 2);
  }
  if (remaining !== 0)
    throwVerification(
      "invalid_shape",
      "principal history frontier is incomplete",
    );
  return frontier;
}

/** The leaf of fields already read from a state, hashed by the core. */
async function leafDigest(fields: Record<string, unknown>): Promise<string> {
  const { outcome } = principalKeyingClient.principalHistoryIndexLeaf({
    state: encodeArtifactJson(fields, LEAF_BOUND),
  });
  return digestHex(outcome);
}

/**
 * The leaf a signed principal state is in its principal's history index. The
 * leaf covers these fields of the state and judges none of them: the state is
 * verified where it is appended.
 */
export function principalHistoryIndexLeaf(
  state: PrincipalPolicySignedState,
): Promise<string> {
  return leafDigest({
    principalType: state.principalType,
    principalId: state.principalId,
    version: state.version,
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
    stateHash: state.stateHash,
    signature: state.signature,
  });
}

const DIGEST_BYTES = 32;

/** What the core answers an index is once leaves are appended to it. */
type IndexStep = NonNullable<
  ReturnType<typeof principalKeyingClient.appendPrincipalHistoryIndex>["index"]
>;

function nodeHash(packed: Uint8Array, offset: number): string {
  return unpackDigest(packed.subarray(offset, offset + DIGEST_BYTES));
}

/** An index step as this package holds one: hashes in lowercase hex. */
function readIndexStep(step: IndexStep | undefined) {
  if (!step || step.nodes.byteLength % (3 * DIGEST_BYTES) !== 0) {
    throw new Error("@tearleads/core answered with a malformed history index");
  }
  const nodes: PrincipalHistoryIndexNode[] = [];
  for (let at = 0; at < step.nodes.byteLength; at += 3 * DIGEST_BYTES) {
    nodes.push({
      hash: nodeHash(step.nodes, at),
      leftHash: nodeHash(step.nodes, at + DIGEST_BYTES),
      rightHash: nodeHash(step.nodes, at + 2 * DIGEST_BYTES),
    });
  }
  return {
    frontier: step.frontier.map((level) =>
      level.byteLength === 0 ? null : unpackDigest(level),
    ),
    rootHash: step.root === undefined ? null : unpackDigest(step.root),
    nodes,
  };
}

/**
 * The index with `leafHashes` appended, and its root: one crossing into the
 * core, which joins every node the leaves complete.
 */
function appendLeaves(
  frontier: PrincipalHistoryIndexFrontier,
  leafHashes: readonly string[],
) {
  const { index } = principalKeyingClient.appendPrincipalHistoryIndex({
    frontier: frontier.map((level) =>
      level === null
        ? new Uint8Array()
        : packDigest(level, "principal history frontier"),
    ),
    leaves: packDigests(leafHashes, "principal history leaf"),
    root: true,
  });
  return readIndexStep(index);
}

export async function principalHistoryIndexRoot(
  frontier: PrincipalHistoryIndexFrontier,
  nodes?: Map<string, PrincipalHistoryIndexNode>,
): Promise<string | null> {
  const index = appendLeaves(frontier, []);
  for (const node of index.nodes) {
    if (!nodes?.has(node.hash)) nodes?.set(node.hash, node);
  }
  return index.rootHash;
}

/** Build privately; the caller publishes this only with an accepted page. */
interface AppendedPrincipalHistoryIndex {
  readonly frontier: PrincipalHistoryIndexFrontier;
  readonly rootHash: string | null;
  readonly nodes: readonly PrincipalHistoryIndexNode[];
}

export async function appendPrincipalHistoryIndex(
  previous: PrincipalHistoryIndexFrontier,
  states: readonly PrincipalPolicySignedState[],
): Promise<AppendedPrincipalHistoryIndex> {
  const leaves: string[] = [];
  for (const state of states) {
    leaves.push(await principalHistoryIndexLeaf(state));
  }
  return appendLeaves(previous, leaves);
}

type ReadNode = (hash: string) => Promise<PrincipalHistoryIndexNode | null>;

/**
 * A value of a walk as it crosses: text no longer than a hash and one
 * character, which is as far from a hash as any longer text, and any object
 * as an empty one, which is as far from text. Nothing the core refuses a
 * value for is lost.
 */
function crossWalkValue(value: unknown): unknown {
  if (typeof value === "string") return value.slice(0, 65);
  return typeof value === "object" && value !== null ? {} : value;
}

function crossNode(node: unknown): unknown {
  if (!isObject(node)) return crossWalkValue(node);
  const { hash, leftHash, rightHash } = node;
  return {
    hash: crossWalkValue(hash),
    leftHash: crossWalkValue(leftHash),
    rightHash: crossWalkValue(rightHash),
  };
}

/**
 * What the store answers at each level of the way down from `rootHash`,
 * each node read by the hash the node above it names. The walk stops where
 * the store holds no node or a node names no child: the core refuses there.
 */
async function readWalk(
  rootHash: string,
  path: readonly boolean[],
  readNode: ReadNode,
): Promise<unknown[]> {
  const nodes: unknown[] = [];
  let hash: unknown = rootHash;
  for (const right of path) {
    if (typeof hash !== "string") break;
    const node: unknown = await readNode(hash);
    nodes.push(crossNode(node));
    if (!isObject(node)) break;
    const { leftHash, rightHash } = node;
    hash = right ? rightHash : leftHash;
  }
  return nodes;
}

/** Fetch at most one content-addressed node per level, never a history array. */
export async function resolvePrincipalHistoryIndexProof(input: {
  readonly rootHash: string;
  readonly treeSize: number;
  readonly version: number;
  readonly readNode: ReadNode;
}): Promise<{
  readonly leafHash: string;
  readonly proof: TransparencyInclusionProof;
}> {
  const { treeSize, version } = input;
  const walk = {
    rootHash: crossWalkValue(input.rootHash),
    treeSize: crossWalkValue(treeSize),
    version: crossWalkValue(version),
  };
  const ask = (nodes?: unknown[]) =>
    principalKeyingClient.resolvePrincipalHistoryIndexProof({
      walk: encodeArtifactJson({ ...walk, nodes }, WALK_BOUND),
    }).outcome;
  // The core says which way the walk goes, the store is read here, and the
  // core then checks every node read, in order.
  let outcome = ask();
  if (outcome.case === "path") {
    outcome = ask(
      await readWalk(input.rootHash, outcome.value.right, input.readNode),
    );
  }
  if (outcome.case !== "proof") {
    return outcome.case === "refusal"
      ? throwCoreRefusal(outcome.value)
      : throwCoreRefusal(undefined);
  }
  return {
    leafHash: unpackDigest(outcome.value.leafHash),
    proof: {
      version: 1,
      treeSize,
      leafIndex: version - 1,
      auditPath: unpackDigests(outcome.value.auditPath),
    },
  };
}

export async function createPrincipalHistoryIndexProof(
  input: Parameters<typeof resolvePrincipalHistoryIndexProof>[0],
): Promise<TransparencyInclusionProof> {
  return (await resolvePrincipalHistoryIndexProof(input)).proof;
}
