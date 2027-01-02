import {
  ADMIN,
  ADMIN_B,
  type ChainStep,
  MEMBER_B,
  type NamedArgs,
  policyWorld,
  withState,
} from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  bundleOf,
  chainEntry,
  envelopeOf,
  type VectorEntry,
} from "../principalPolicy/principalPolicyVectors.testFixtures";

/*
 * The current policies the vector tests record: the artifacts of a verified
 * history's current state, and a whole bundle held to the history.
 */

type Fields = Record<string, unknown>;

const GROUP = { principalId: "group-1", principalType: "group" };
const OTHER_HASH = "ab".repeat(32);
const ADMIN_ENVELOPE = envelopeOf("user-admin");
const B_ENVELOPE = envelopeOf("user-b", 2);

/** The artifacts of a bundle's current state. */
function currentOf(entry: VectorEntry, change: Fields = {}): Fields {
  const { previousStates: _, ...current } = bundleOf([entry]);
  return { ...current, ...change };
}

/**
 * The entry artifacts hold, as a chain holds one. A vector spells it beside
 * the artifacts so that its replay in the core has the entry in hand.
 */
interface Artifacts {
  readonly currentState?: unknown;
  readonly currentProjection?: unknown;
  readonly currentGrants?: unknown;
}

function entryOf<T extends Artifacts>(artifacts: T): Fields {
  const { currentState, currentProjection, currentGrants } = artifacts;
  return {
    state: currentState,
    projection: currentProjection,
    grants: currentGrants,
  };
}

function envelopesOf(entry: VectorEntry, change: Fields): Fields {
  return {
    currentMemberEnvelopes: {
      ...bundleOf([entry]).currentMemberEnvelopes,
      ...change,
    },
  };
}

async function world() {
  const policy = await policyWorld();
  const alone: ChainStep = { envelopes: [ADMIN_ENVELOPE] };
  const both: ChainStep = {
    projection: [MEMBER_B, ADMIN],
    envelopes: [B_ENVELOPE, ADMIN_ENVELOPE],
  };
  const entries = await policy.signed(alone, both, both);
  const [first, second, third] = entries;
  if (!first || !second || !third) throw new Error("missing entry");
  /** The history of the first `count` states. */
  const history = (count: number) => ({
    input: GROUP,
    pages: [
      {
        entries: entries.slice(0, count).map(chainEntry),
        signerPublicKeys: [policy.admin, policy.second],
      },
    ],
  });
  return { signed: policy.signed, entries, first, second, third, history };
}

type World = Awaited<ReturnType<typeof world>>;

function currentCases({ history, second, third }: World): NamedArgs[] {
  const of = (name: string, current: Fields): NamedArgs => ({
    name,
    args: { ...history(3), current },
  });
  const resigned = withState(third, {
    signature: `${third.state.signature.slice(0, -4)}AAA=`,
  });
  return [
    of("the current state's artifacts", currentOf(third)),
    of("an earlier state's artifacts", currentOf(second)),
    of("the state with another signature", currentOf(resigned)),
    of(
      "the state changed after it was hashed",
      currentOf(withState(third, { keyEpoch: 2 })),
    ),
    of(
      "a projection the state does not commit to",
      currentOf(third, { currentProjection: [ADMIN] }),
    ),
    of(
      "another payload",
      currentOf(third, { currentPayload: { ciphertext: "other" } }),
    ),
    of("a payload that is null", currentOf(third, { currentPayload: null })),
    of(
      "envelopes of another principal",
      currentOf(third, envelopesOf(third, { principalId: "group-2" })),
    ),
    of(
      "envelopes of another state",
      currentOf(third, envelopesOf(third, { stateHash: OTHER_HASH })),
    ),
    of(
      "envelopes the state does not commit to",
      currentOf(third, envelopesOf(third, { envelopes: [ADMIN_ENVELOPE] })),
    ),
    of(
      "another signature beside another payload",
      currentOf(resigned, { currentPayload: { ciphertext: "other" } }),
    ),
    of(
      "another payload beside envelopes of another principal",
      currentOf(third, {
        currentPayload: { ciphertext: "other" },
        ...envelopesOf(third, { principalId: "group-2" }),
      }),
    ),
  ];
}

async function bundleCases(given: World): Promise<NamedArgs[]> {
  const { history, entries, first, second, third } = given;
  const of = <T extends Artifacts>(
    name: string,
    bundle: T,
    count = 3,
  ): NamedArgs => ({
    name,
    args: { ...history(count), bundle, currentEntry: entryOf(bundle) },
  });
  const whole = bundleOf(entries.slice(0, 3));
  const fork = await given.signed(
    { envelopes: [ADMIN_ENVELOPE] },
    { projection: [ADMIN, ADMIN_B], envelopes: [ADMIN_ENVELOPE] },
  );
  const [, forked] = fork;
  const others = await given.signed(
    { principalId: "group-2" },
    { principalId: "group-2" },
  );
  const stranger = others[1];
  if (!forked || !stranger) throw new Error("missing entry");
  const previous = (states: unknown) => ({
    ...whole,
    previousStates: states,
  });
  return [
    of("the history's whole bundle", whole),
    of("a bundle of one state", bundleOf([first]), 1),
    of("a bundle with a state missing", previous([chainEntry(first)])),
    of(
      "a bundle with a state too many",
      previous([chainEntry(first), chainEntry(second), chainEntry(second)]),
    ),
    of("a bundle whose previous states are no array", previous(5)),
    of(
      "a bundle with its previous states out of order",
      previous([chainEntry(second), chainEntry(first)]),
    ),
    of(
      "a bundle with another state at the second version",
      previous([chainEntry(first), chainEntry(forked)]),
    ),
    of(
      "a bundle with a previous state changed after it was hashed",
      previous([
        chainEntry(first),
        chainEntry(withState(second, { keyEpoch: 2 })),
      ]),
    ),
    of(
      "a bundle with a previous state of another principal",
      previous([chainEntry(first), chainEntry(stranger)]),
    ),
    of("a bundle with a previous state that is null", previous([null, null])),
    of("a bundle with another payload", {
      ...whole,
      currentPayload: { ciphertext: "other" },
    }),
    of("a bundle of an earlier state", bundleOf(entries.slice(0, 2))),
    of("a bundle with a state missing and another payload", {
      ...previous([chainEntry(third)]),
      currentPayload: { ciphertext: "other" },
    }),
  ];
}

export async function policyCurrentCases() {
  const given = await world();
  return {
    current: currentCases(given),
    bundle: await bundleCases(given),
  };
}
