import {
  ADMIN,
  MEMBER_B,
  type NamedArgs,
  policyWorld,
  withState,
} from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  chainEntry,
  member,
  type VectorEntry,
} from "../principalPolicy/principalPolicyVectors.testFixtures";
import { createPrincipalPolicyHistoryVerifier } from "./principalPolicyHistory";
import { createPrincipalHistoryIndexProof } from "./principalPolicyHistoryIndex";
import { finishedHistory } from "./principalPolicyHistoryVectors.testFixtures";

/*
 * The reference proofs the vector tests record: entries of a history of
 * five states, each selected by an inclusion proof against the history's
 * index root.
 */

type Fields = Record<string, unknown>;

const GROUP = { principalId: "group-1", principalType: "group" };
const OTHER_HASH = "ab".repeat(32);

function headOf(entry: VectorEntry): Fields {
  return {
    principalType: entry.state.principalType,
    principalId: entry.state.principalId,
    version: entry.state.version,
    keyEpoch: entry.state.keyEpoch,
    stateHash: entry.state.stateHash,
    keyFingerprint: entry.state.keyFingerprint,
  };
}

async function historyOfFive() {
  const { admin, signed } = await policyWorld();
  const entries = await signed(
    {},
    { projection: [MEMBER_B, ADMIN] },
    { projection: [MEMBER_B, ADMIN, member("user-a")] },
    { projection: [MEMBER_B, ADMIN, member("user-a")] },
    { projection: [MEMBER_B, ADMIN, member("user-a")] },
  );
  const beyond = await signed({}, {}, {}, {}, {}, {});
  const pages = [
    { entries: entries.map(chainEntry), signerPublicKeys: [admin] },
  ];
  const history = { input: GROUP, pages };
  const { appended, history: verified } = await finishedHistory(
    createPrincipalPolicyHistoryVerifier,
    history,
  );
  const nodes = new Map(
    appended.flatMap(({ indexNodes }) =>
      indexNodes.map((node) => [node.hash, node]),
    ),
  );
  const proofOf = (version: number, treeSize = entries.length) =>
    createPrincipalHistoryIndexProof({
      rootHash: verified.indexRootHash,
      treeSize,
      version,
      readNode: async (hash) => nodes.get(hash) ?? null,
    });
  return { entries, beyond, history, proofOf };
}

type World = Awaited<ReturnType<typeof historyOfFive>>;

/** An entry selected from a history: what a reference proof holds. */
interface Selected {
  readonly reference: Fields;
  readonly entry: unknown;
  readonly proof: { readonly auditPath: readonly string[] };
}

/** A selected entry, or one with a part of it replaced by any value. */
type Item = Selected | Fields;

async function selected(world: World, version: number): Promise<Selected> {
  const entry = world.entries[version - 1];
  if (!entry) throw new Error("missing entry");
  return {
    reference: headOf(entry),
    entry: chainEntry(entry),
    proof: await world.proofOf(version),
  };
}

function changed(
  item: Selected,
  part: "proof" | "reference",
  change: Fields,
): Item {
  return { ...item, [part]: { ...item[part], ...change } };
}

async function proofCases(world: World): Promise<[string, Item[]][]> {
  const second = await selected(world, 2);
  const fourth = await selected(world, 4);
  const { proof } = second;
  const withProof = (change: Fields) => [changed(second, "proof", change)];
  return [
    ["a proof of another tree size", withProof({ treeSize: 4 })],
    ["a proof of another leaf", withProof({ leafIndex: 2 })],
    ["a proof of a leaf past the tree", withProof({ leafIndex: 5 })],
    [
      "a proof with a node missing",
      withProof({ auditPath: proof.auditPath.slice(1) }),
    ],
    [
      "a proof with a node too many",
      withProof({ auditPath: [...proof.auditPath, OTHER_HASH] }),
    ],
    [
      "a proof with another node",
      withProof({ auditPath: [OTHER_HASH, ...proof.auditPath.slice(1)] }),
    ],
    [
      "a proof with a node that is no hash",
      withProof({ auditPath: ["AB".repeat(32), ...proof.auditPath.slice(1)] }),
    ],
    ["a proof of another version", withProof({ version: 2 })],
    ["a proof with a tree size of zero", withProof({ treeSize: 0 })],
    ["a proof with another field", withProof({ note: "kept" })],
    ["another entry's proof", [{ ...second, proof: fourth.proof }]],
  ];
}

async function entryCases(world: World): Promise<[string, Item[]][]> {
  const second = await selected(world, 2);
  const third = await selected(world, 3);
  const entry = world.entries[1];
  const sixth = world.beyond[5];
  if (!entry || !sixth) throw new Error("missing entry");
  const { proof } = second;
  return [
    [
      "an entry changed after it was hashed",
      [
        {
          ...second,
          entry: chainEntry(withState(entry, { keyEpoch: 2 })),
        },
      ],
    ],
    ["an entry that is null", [{ ...second, entry: null }]],
    ["another entry than the reference's", [{ ...second, entry: third.entry }]],
    [
      "an entry with another signature",
      [
        {
          ...second,
          entry: chainEntry(withState(entry, { signature: "c2ln" })),
        },
      ],
    ],
    [
      "an entry past the history",
      [
        {
          reference: headOf(sixth),
          entry: chainEntry(sixth),
          proof: { ...proof, leafIndex: 5 },
        },
      ],
    ],
    [
      "an entry changed after it was hashed beside a proof of another version",
      [
        {
          ...changed(second, "proof", { version: 2 }),
          entry: chainEntry(withState(entry, { keyEpoch: 2 })),
        },
      ],
    ],
    [
      "another entry than the reference's beside a proof of another version",
      [{ ...changed(second, "proof", { version: 2 }), entry: third.entry }],
    ],
    [
      "a second reference with a proof of another leaf behind a first that holds",
      [third, changed(second, "proof", { leafIndex: 2 })],
    ],
  ];
}

export async function historyReferenceCases(): Promise<NamedArgs[]> {
  const world = await historyOfFive();
  const first = await selected(world, 1);
  const second = await selected(world, 2);
  const fourth = await selected(world, 4);
  const fifth = await selected(world, 5);
  const of = (references: readonly Item[], checkpointReference?: Item) => ({
    ...world.history,
    references,
    ...(checkpointReference === undefined ? {} : { checkpointReference }),
  });
  const accepted: [string, Fields][] = [
    ["no references", of([])],
    ["references to two states", of([fourth, second])],
    ["a reference to the current state", of([fifth])],
    ["a reference and a checkpoint reference", of([second], first)],
    ["a checkpoint reference alone", of([], fourth)],
    [
      "a checkpoint reference with a proof of another leaf",
      of([second], changed(first, "proof", { leafIndex: 1 })),
    ],
  ];
  const refused = [
    ...(await proofCases(world)),
    ...(await entryCases(world)),
  ].map(([name, references]): [string, Fields] => [name, of(references)]);
  // An entry that is its proof's leaf and not what its reference cites.
  const cited = (name: string, change: Fields): [string, Fields] => [
    `a reference with another ${name} than its entry`,
    of([fourth, changed(second, "reference", change)]),
  ];
  const miscited = [
    cited("state hash", { stateHash: OTHER_HASH }),
    cited("key epoch", { keyEpoch: 2 }),
    cited("key fingerprint", { keyFingerprint: OTHER_HASH }),
  ];
  return [...accepted, ...refused, ...miscited].map(([name, args]) => ({
    name,
    args,
  }));
}
