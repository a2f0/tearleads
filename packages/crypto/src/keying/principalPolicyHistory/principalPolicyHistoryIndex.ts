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
/** The most leaves one request appends: `PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT`. */
const MAX_LEAVES_PER_REQUEST = 128;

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
  const pack = (levels: PrincipalHistoryIndexFrontier) =>
    levels.map((level) =>
      level === null
        ? new Uint8Array()
        : packDigest(level, "principal history frontier"),
    );
  const nodes = new Map<string, PrincipalHistoryIndexNode>();
  let levels = frontier;
  let at = 0;
  // One request appends at most a page of leaves; the last asks the root.
  for (;;) {
    const leaves = leafHashes.slice(at, at + MAX_LEAVES_PER_REQUEST);
    at += leaves.length;
    const last = at >= leafHashes.length;
    const step = readIndexStep(
      principalKeyingClient.appendPrincipalHistoryIndex({
        frontier: pack(levels),
        leaves: packDigests(leaves, "principal history leaf"),
        root: last,
      }).index,
    );
    for (const node of step.nodes) {
      if (!nodes.has(node.hash)) nodes.set(node.hash, node);
    }
    levels = step.frontier;
    if (last) {
      return {
        frontier: step.frontier,
        rootHash: step.rootHash,
        nodes: [...nodes.values()],
      };
    }
  }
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

const HASH = /^[0-9a-f]{64}$/;

/** Text longer than a hash, as it crosses: text that is no hash either. */
const LONGER_THAN_A_HASH = "longer than a hash";

/**
 * A value of a walk as it crosses. Text longer than a hash crosses as short
 * text that is no hash, and any object as an empty one: each is refused in
 * the words the value itself is, and none of its content crosses.
 */
function crossWalkValue(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > 64 ? LONGER_THAN_A_HASH : value;
  }
  return typeof value === "object" && value !== null ? {} : value;
}

/**
 * What the store answers at each level of the way down from `rootHash`,
 * each node read by the hash the node above it names. Every property of a
 * node is read once. The walk stops at the first node the core refuses for
 * what it holds: one the store does not hold under the hash asked, or one
 * with a child that is no hash. No hash the store is asked for is other
 * than 64 hex digits a node named.
 *
 * Whether a node's children hash to it is the core's to say, behind the
 * walk: a store that holds a node whose children do not is read for the
 * levels below it, at most one read a level, before the walk is refused.
 * The store is untrusted either way, and a proof stands on no node the core
 * did not check.
 */
async function readWalk(
  rootHash: unknown,
  path: readonly boolean[],
  readNode: ReadNode,
): Promise<unknown[]> {
  const nodes: unknown[] = [];
  let asked = rootHash;
  for (const right of path) {
    if (typeof asked !== "string" || !HASH.test(asked)) break;
    const node: unknown = await readNode(asked);
    if (!isObject(node)) {
      nodes.push(crossWalkValue(node));
      break;
    }
    const { hash, leftHash, rightHash } = node;
    nodes.push({
      hash: crossWalkValue(hash),
      leftHash: crossWalkValue(leftHash),
      rightHash: crossWalkValue(rightHash),
    });
    const children = [leftHash, rightHash];
    const refused =
      hash !== asked ||
      children.some((child) => typeof child !== "string" || !HASH.test(child));
    if (refused) break;
    asked = right ? rightHash : leftHash;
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
  // Each field is read once: what is judged is what is walked.
  const { rootHash, treeSize, version, readNode } = input;
  const walk = {
    rootHash: crossWalkValue(rootHash),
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
    outcome = ask(await readWalk(rootHash, outcome.value.right, readNode));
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
