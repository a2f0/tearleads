import { test } from "bun:test";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { policyWorld } from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  appendPrincipalHistoryIndex,
  type PrincipalHistoryIndexNode,
  principalHistoryIndexRoot,
  resolvePrincipalHistoryIndexProof,
} from "./principalPolicyHistoryIndex";

const RESOLVE = "resolvePrincipalHistoryIndexProof";
const ROOT = "principalHistoryIndexRoot";

/** What a node store holds: for each hash asked of it, what it answers. */
type Store = readonly (readonly [string, unknown])[];

interface ResolveArgs {
  readonly rootHash: string;
  readonly treeSize: number;
  readonly version: number;
  readonly store: Store;
}

async function resolve(args: ResolveArgs) {
  const store = new Map(args.store);
  const asked: string[] = [];
  const resolved = await resolvePrincipalHistoryIndexProof({
    rootHash: args.rootHash,
    treeSize: args.treeSize,
    version: args.version,
    readNode: async (hash) => {
      asked.push(hash);
      return (store.get(hash) ?? null) as PrincipalHistoryIndexNode | null;
    },
  });
  return { ...resolved, asked };
}

/** The index of a history of `size` states: its root and its nodes. */
async function indexOf(size: number) {
  const { chain } = await policyWorld();
  const entries = await chain(...Array.from({ length: size }, () => ({})));
  const index = await appendPrincipalHistoryIndex(
    [],
    entries.map((entry) => entry.state),
  );
  if (!index.rootHash) throw new Error("an index of states has a root");
  const store: Store = index.nodes.map((node) => [node.hash, node]);
  return { rootHash: index.rootHash, store, frontier: index.frontier };
}

const OTHER_HASH = "ab".repeat(32);

async function acceptedCases(): Promise<[string, ResolveArgs][]> {
  const cases: [string, ResolveArgs][] = [];
  for (const treeSize of [1, 2, 3, 5, 8, 13]) {
    const index = await indexOf(treeSize);
    for (let version = 1; version <= treeSize; version += 1) {
      cases.push([
        `state ${version} of ${treeSize}`,
        { rootHash: index.rootHash, treeSize, version, store: index.store },
      ]);
    }
  }
  return cases;
}

async function refusedCases(): Promise<[string, unknown][]> {
  const { rootHash, store } = await indexOf(5);
  const of = (change: Record<string, unknown>) => ({
    rootHash,
    treeSize: 5,
    version: 2,
    store,
    ...change,
  });
  const [top] = store.filter(([hash]) => hash === rootHash);
  const node = top?.[1] as PrincipalHistoryIndexNode;
  const child = store.find(([hash]) => hash === node.leftHash)?.[1];
  const inner = child as PrincipalHistoryIndexNode;
  const replaced = (hash: string, answer: unknown): Store =>
    store.map(([key, value]) => [key, key === hash ? answer : value]);
  return [
    ["a version of zero", of({ version: 0 })],
    ["a version past the tree", of({ version: 6 })],
    ["a version between two", of({ version: 1.5 })],
    ["a version that is text", of({ version: "2" })],
    ["a tree of no states", of({ treeSize: 0, version: 0 })],
    ["a tree size between two", of({ treeSize: 5.5 })],
    ["a tree size that is not a number", of({ treeSize: Number.NaN })],
    ["a root that is no hash", of({ rootHash: rootHash.toUpperCase() })],
    ["a root that is a number", of({ rootHash: 5 })],
    [
      "a version out of range and a root that is no hash",
      of({ version: 9, rootHash: "x" }),
    ],
    ["a store with no nodes", of({ store: [] })],
    [
      "a store without the second node",
      of({ store: replaced(inner.hash, null) }),
    ],
    ["a root no node of the store hashes to", of({ rootHash: OTHER_HASH })],
    [
      "a node that names another hash",
      of({ store: replaced(rootHash, { ...node, hash: OTHER_HASH }) }),
    ],
    ["a node that is a number", of({ store: replaced(rootHash, 5) })],
    [
      "a node whose left child is no hash",
      of({ store: replaced(rootHash, { ...node, leftHash: "x" }) }),
    ],
    [
      "a node whose right child is a number",
      of({ store: replaced(rootHash, { ...node, rightHash: 5 }) }),
    ],
    [
      "a node with no children that are hashes",
      of({
        store: replaced(rootHash, {
          hash: rootHash,
          leftHash: 1,
          rightHash: 2,
        }),
      }),
    ],
    [
      "a node whose children are swapped",
      of({
        store: replaced(rootHash, {
          ...node,
          leftHash: node.rightHash,
          rightHash: node.leftHash,
        }),
      }),
    ],
    [
      "a second node whose children do not hash to it",
      of({ store: replaced(inner.hash, { ...inner, rightHash: OTHER_HASH }) }),
    ],
    [
      "a second node that names another hash",
      of({ store: replaced(inner.hash, { ...inner, hash: OTHER_HASH }) }),
    ],
    [
      "a tree of one state and a store never asked",
      { rootHash, treeSize: 1, version: 1, store: [] },
    ],
    ["a larger tree than the root is of", of({ treeSize: 64, version: 40 })],
  ];
}

async function rootCases(): Promise<KeyingVectorCase[]> {
  const cases: KeyingVectorCase[] = [
    { name: `${ROOT} of an empty frontier`, op: ROOT, args: { frontier: [] } },
  ];
  for (const size of [1, 2, 3, 5, 8, 13]) {
    const { frontier } = await indexOf(size);
    cases.push({
      name: `${ROOT} of the frontier of ${size} states`,
      op: ROOT,
      args: { frontier },
    });
  }
  return cases;
}

test("the history index answers as its recorded vectors say", async () => {
  const resolved = [...(await acceptedCases()), ...(await refusedCases())];
  await expectKeyingVectorFile(
    "principal/history_index.jsonl",
    [
      "resolvePrincipalHistoryIndexProof against a node store, spelled as what",
      "the store answers for each hash asked of it, with the hashes it was",
      "asked for; and principalHistoryIndexRoot of a frontier.",
      "Recorded from packages/crypto/src/keying/principalPolicyHistory at",
      "d9db84d1e, before the core replaced the walk, under Bun 1.4.3.",
    ],
    [
      ...resolved.map(([name, args]) => ({
        name: `${RESOLVE} of ${name}`,
        op: RESOLVE,
        args: args as Record<string, unknown>,
      })),
      ...(await rootCases()),
    ],
    {
      [RESOLVE]: resolve,
      [ROOT]: async ({ frontier }: { frontier: (string | null)[] }) => ({
        rootHash: await principalHistoryIndexRoot(frontier),
      }),
    },
  );
});
