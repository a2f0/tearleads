import { test } from "bun:test";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import { verifyPrincipalPolicyCheckpoint } from "./principalPolicy";
import { normalizePrincipalPolicyStateChainEntry } from "./principalPolicyChainEntry";
import {
  principalPolicyEntryForReference,
  principalPolicyStateMatchesReference,
} from "./principalPolicyReference";
import { getPrincipalPolicyTransitionMismatch } from "./principalPolicyTransition";
import {
  ADMIN,
  ADMIN_B,
  authorityHead,
  beside,
  type ChainStep,
  MEMBER_B,
  policyWorld,
} from "./principalPolicyVectorCases.testFixtures";
import {
  chainEntry,
  member,
  type VectorEntry,
} from "./principalPolicyVectors.testFixtures";

const ENTRY = "normalizePrincipalPolicyStateChainEntry";
const TRANSITION = "getPrincipalPolicyTransitionMismatch";
const CHECKPOINT = "verifyPrincipalPolicyCheckpoint";
const ENTRY_FOR_REFERENCE = "principalPolicyEntryForReference";
const MATCHES = "principalPolicyStateMatchesReference";

const GRANT_READ = { containerId: "container-1", accessLevel: "read" } as const;
const GRANT_WRITE = {
  containerId: "container-1",
  accessLevel: "write",
} as const;
const GRANT_TWO = { containerId: "container-2", accessLevel: "read" } as const;

/** One chain entry, read alone: its class of refusal is its normalizer's. */
async function entryCases(): Promise<KeyingVectorCase[]> {
  const { chain } = await policyWorld();
  const one = async (step = {}): Promise<VectorEntry> => {
    const [entry] = await chain(step);
    if (!entry) throw new Error("missing entry");
    return entry;
  };
  const plain = await one();
  const granted = await one({ grants: [GRANT_READ] });
  const named: [string, VectorEntry][] = [
    ["an admin's first state", plain],
    [
      "a state with members and grants out of order",
      await one({
        projection: [MEMBER_B, ADMIN, member("user-a")],
        grants: [GRANT_TWO, GRANT_READ],
      }),
    ],
    ["a state with no members", await one({ projection: [] })],
    [
      "a state that cites an external authority",
      await one({ externalAuthority: authorityHead(3) }),
    ],
    ["a state of another principal type", await one({ principalType: "user" })],
    [
      "a projection with an uppercase fingerprint",
      beside(plain, { projection: [member("user-admin", "admin", "AB")] }),
    ],
    [
      "a state with a key epoch of zero",
      await one({ signed: { keyEpoch: 0 } }),
    ],
    [
      "a state with a short key",
      await one({ signed: { encapsulationPublicKey: "AAAA" } }),
    ],
    [
      "a state with another state's hash",
      await one({ unsigned: { stateHash: "ab".repeat(32) } }),
    ],
    [
      "a projection that names a member twice",
      beside(plain, { projection: [ADMIN, ADMIN] }),
    ],
    [
      "a projection with another role than the state's",
      beside(plain, { projection: [member("user-admin")] }),
    ],
    [
      "a state whose membership root is of other members",
      await one({ members: [{ userId: "user-x" }] }),
    ],
    [
      "a state that counts more members than its projection",
      await one({ signed: { memberCount: 5 } }),
    ],
    [
      "a grant of another level than there is",
      beside(plain, {
        grants: [{ containerId: "container-1", accessLevel: "owner" as never }],
      }),
    ],
    [
      "two grants on one container",
      beside(plain, { grants: [GRANT_READ, GRANT_WRITE] }),
    ],
    ["a state whose grant is omitted", beside(granted, { grants: [] })],
    [
      "a state that counts more grants than it has",
      await one({ grants: [GRANT_READ], signed: { grantCount: 2 } }),
    ],
  ];
  return named.map(([name, entry]) => ({
    name: `${ENTRY} of ${name}`,
    op: ENTRY,
    args: { entry: chainEntry(entry) },
  }));
}

/** Two entries, the second read as the first's successor. */
async function transitionCases(): Promise<KeyingVectorCase[]> {
  const { chain } = await policyWorld();
  const pair = async (
    ...steps: ChainStep[]
  ): Promise<{ previous: unknown; current: unknown }> => {
    const entries = await chain(...steps);
    const previous = entries.at(-2);
    const current = entries.at(-1);
    if (!previous || !current) throw new Error("missing entry");
    return { previous: chainEntry(previous), current: chainEntry(current) };
  };
  const twoMembers = { projection: [ADMIN, MEMBER_B] };
  const named: [string, { previous: unknown; current: unknown }][] = [
    ["a routine successor", await pair({}, {})],
    ["a member added", await pair({}, twoMembers)],
    [
      "a member promoted",
      await pair(twoMembers, { projection: [ADMIN, ADMIN_B] }),
    ],
    [
      "a member dropped under a new key",
      await pair(twoMembers, { keyEpoch: 2, keyFill: 8 }),
    ],
    [
      "a grant changed and one added",
      await pair(
        { grants: [GRANT_READ] },
        { grants: [GRANT_WRITE, GRANT_TWO] },
      ),
    ],
    [
      "a grant dropped under a new key",
      await pair({ grants: [GRANT_READ] }, { keyEpoch: 2, keyFill: 8 }),
    ],
    ["another principal", await pair({}, { principalId: "group-2" })],
    [
      "another principal type",
      await pair({}, { principalType: "organization" }),
    ],
    ["a version skipped", await pair({}, { version: 3 })],
    ["the same version", await pair({}, { version: 1 })],
    [
      "another previous hash",
      await pair({}, { prevStateHash: "ab".repeat(32) }),
    ],
    ["no previous hash", await pair({}, { prevStateHash: null })],
    [
      "a lower key epoch",
      await pair({}, { keyEpoch: 2, keyFill: 8 }, { keyEpoch: 1, keyFill: 6 }),
    ],
    ["a key epoch two on", await pair({}, { keyEpoch: 3, keyFill: 8 })],
    ["another key at the same epoch", await pair({}, { keyFill: 8 })],
    ["a new epoch with the same key", await pair({}, { keyEpoch: 2 })],
    ["a member dropped at the same epoch", await pair(twoMembers, {})],
    [
      "an admin demoted at the same epoch",
      await pair({ projection: [ADMIN, ADMIN_B] }, twoMembers),
    ],
    [
      "a member dropped at a new epoch with the same key",
      await pair(twoMembers, { keyEpoch: 2 }),
    ],
    [
      "a grant dropped at the same epoch",
      await pair({ grants: [GRANT_READ, GRANT_TWO] }, { grants: [GRANT_READ] }),
    ],
    [
      "a continuing member with another identity",
      await pair(twoMembers, {
        projection: [ADMIN, member("user-b", "member", "cd")],
      }),
    ],
    [
      "a returning member with another identity under a new key",
      await pair(
        twoMembers,
        { keyEpoch: 2, keyFill: 8 },
        {
          keyEpoch: 2,
          keyFill: 8,
          projection: [ADMIN, member("user-b", "member", "cd")],
        },
      ),
    ],
    [
      "another principal at a skipped version",
      await pair({}, { principalId: "group-2", version: 3 }),
    ],
    [
      "a skipped version with another previous hash",
      await pair({}, { version: 3, prevStateHash: "ab".repeat(32) }),
    ],
  ];
  return named.map(([name, args]) => ({
    name: `${TRANSITION} to ${name}`,
    op: TRANSITION,
    args,
  }));
}

const HASH_ONE = "01".repeat(32);
const HASH_TWO = "02".repeat(32);
const HASH_THREE = "03".repeat(32);

function head(version: number, stateHash: string, change = {}) {
  return {
    principalType: "group",
    principalId: "group-1",
    version,
    keyEpoch: 1,
    stateHash,
    keyFingerprint: "34".repeat(32),
    ...change,
  };
}

function checkpointCases(): KeyingVectorCase[] {
  const chain = [
    { state: { version: 1, stateHash: HASH_ONE } },
    { state: { version: 2, stateHash: HASH_TWO } },
    { state: { version: 3, stateHash: HASH_THREE } },
  ];
  const currentState = {
    principalType: "group",
    principalId: "group-1",
    version: 3,
    stateHash: HASH_THREE,
  };
  const at = (version: number, stateHash: string, change = {}) => ({
    principalType: "group",
    principalId: "group-1",
    version,
    stateHash,
    ...change,
  });
  const named: [string, unknown, unknown?][] = [
    ["no checkpoint", null],
    ["an undefined checkpoint", undefined],
    ["a checkpoint at the state", at(3, HASH_THREE)],
    ["a checkpoint at an earlier state", at(1, HASH_ONE)],
    ["a checkpoint at the state before", at(2, HASH_TWO)],
    [
      "a checkpoint of another principal",
      at(3, HASH_THREE, { principalId: "group-2" }),
    ],
    [
      "a checkpoint of another principal type",
      at(3, HASH_THREE, { principalType: "organization" }),
    ],
    ["a checkpoint ahead of the state", at(4, HASH_THREE)],
    [
      "a checkpoint far ahead of the state",
      at(Number.MAX_SAFE_INTEGER, HASH_ONE),
    ],
    ["a checkpoint at the state with another hash", at(3, HASH_ONE)],
    ["a checkpoint at an earlier state with another hash", at(2, HASH_ONE)],
    ["a checkpoint at version zero", at(0, HASH_ONE)],
    ["a checkpoint at a negative version", at(-1, HASH_ONE)],
    ["a checkpoint between two versions", at(1.5, HASH_ONE)],
    [
      "a checkpoint at an earlier state the chain does not hold",
      at(1, HASH_ONE),
      chain.slice(1),
    ],
    ["a checkpoint at an earlier state with no chain", at(1, HASH_ONE), []],
    ["a checkpoint at the state with no chain", at(3, HASH_THREE), []],
    [
      "a checkpoint of another principal ahead of the state",
      at(4, HASH_THREE, { principalId: "group-2" }),
    ],
  ];
  return named.map(([name, localCheckpoint, given]) => ({
    name: `${CHECKPOINT} against ${name}`,
    op: CHECKPOINT,
    args: { chain: given ?? chain, currentState, localCheckpoint },
  }));
}

function referenceCases(): KeyingVectorCase[] {
  const current = head(3, HASH_THREE);
  const entries = [head(1, HASH_ONE), head(2, HASH_TWO), current].map(
    ({ keyFingerprint, ...rest }) => ({
      state: { ...rest, keyFingerprint },
    }),
  );
  const { keyFingerprint, ...top } = current;
  const policies: [string, Record<string, unknown>][] = [
    [
      "a policy with its history",
      { ...top, state: { keyFingerprint }, history: entries },
    ],
    [
      "a policy with retained history",
      {
        ...top,
        state: { keyFingerprint },
        retainedHistory: entries.slice(0, 2),
      },
    ],
    [
      "a policy with retained history and a history it does not read",
      {
        ...top,
        state: { keyFingerprint },
        retainedHistory: [],
        history: entries,
      },
    ],
    ["a policy with no history", { ...top, state: { keyFingerprint } }],
  ];
  const references: [string, Record<string, unknown>][] = [
    ["the current state", current],
    ["an earlier state", head(1, HASH_ONE)],
    ["the state before", head(2, HASH_TWO)],
    ["another principal", head(3, HASH_THREE, { principalId: "group-2" })],
    [
      "another principal type",
      head(3, HASH_THREE, { principalType: "organization" }),
    ],
    ["another version", head(4, HASH_THREE)],
    ["another key epoch", head(3, HASH_THREE, { keyEpoch: 2 })],
    ["another state hash", head(3, HASH_ONE)],
    [
      "another key fingerprint",
      head(3, HASH_THREE, { keyFingerprint: "ab".repeat(32) }),
    ],
    [
      "an earlier state at another key epoch",
      head(1, HASH_ONE, { keyEpoch: 2 }),
    ],
  ];
  return [
    ...policies.flatMap(([policyName, policy]) =>
      references.map(([referenceName, reference]) => ({
        name: `${ENTRY_FOR_REFERENCE} in ${policyName} of ${referenceName}`,
        op: ENTRY_FOR_REFERENCE,
        args: { policy, reference },
      })),
    ),
    ...references.map(([referenceName, reference]) => ({
      name: `${MATCHES} for ${referenceName}`,
      op: MATCHES,
      args: { state: current, reference },
    })),
  ];
}

type EntryForReferenceInput = Parameters<
  typeof principalPolicyEntryForReference
>[0];

/** Which entry answered: `current`, a position in the history read, or null. */
function entryForReference(args: EntryForReferenceInput) {
  const found = principalPolicyEntryForReference(args);
  if (!found) {
    return { entry: null };
  }
  if (found.state === args.policy.state) {
    return { entry: "current" };
  }
  const history =
    "retainedHistory" in args.policy
      ? args.policy.retainedHistory
      : args.policy.history;
  return { entry: history?.indexOf(found) ?? null };
}

test("policy helpers answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/policy_helpers.jsonl",
    [
      "normalizePrincipalPolicyStateChainEntry (its projection and grants),",
      "getPrincipalPolicyTransitionMismatch, verifyPrincipalPolicyCheckpoint,",
      "principalPolicyEntryForReference (which entry answered), and",
      "principalPolicyStateMatchesReference.",
      "Recorded from packages/crypto/src/keying/principalPolicy at df0f5b51e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [
      ...(await entryCases()),
      ...(await transitionCases()),
      ...checkpointCases(),
      ...referenceCases(),
    ],
    {
      [ENTRY]: async (args: {
        entry: Parameters<typeof normalizePrincipalPolicyStateChainEntry>[0];
      }) => {
        const entry = await normalizePrincipalPolicyStateChainEntry(args.entry);
        return {
          stateHash: entry.state.stateHash,
          projection: entry.projection,
          grants: entry.grants,
        };
      },
      [TRANSITION]: (
        args: Parameters<typeof getPrincipalPolicyTransitionMismatch>[0],
      ) => getPrincipalPolicyTransitionMismatch(args),
      [CHECKPOINT]: (
        args: Parameters<typeof verifyPrincipalPolicyCheckpoint>[0],
      ) => {
        verifyPrincipalPolicyCheckpoint(args);
        return null;
      },
      [ENTRY_FOR_REFERENCE]: entryForReference,
      [MATCHES]: (args: {
        state: Parameters<typeof principalPolicyStateMatchesReference>[0];
        reference: Parameters<typeof principalPolicyStateMatchesReference>[1];
      }) => principalPolicyStateMatchesReference(args.state, args.reference),
    },
  );
});
