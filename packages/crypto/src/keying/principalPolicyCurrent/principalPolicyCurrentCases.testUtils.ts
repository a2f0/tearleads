import {
  ADMIN,
  ADMIN_B,
  authorityHead,
  authorityOf,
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
 * history's current state, a successor of it, a mutation it authorizes, and
 * a whole bundle held to the history.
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
  const entries = await policy.signed(alone, both, both, both);
  const [first, second, third, fourth] = entries;
  if (!first || !second || !third || !fourth) throw new Error("missing entry");
  const keys = [policy.admin, policy.second];
  /** The history of the first `count` states. */
  const history = (count: number, given = entries) => ({
    input: GROUP,
    pages: [
      {
        entries: given.slice(0, count).map(chainEntry),
        signerPublicKeys: keys,
      },
    ],
  });
  return {
    signed: policy.signed,
    admin: policy.admin,
    secondSigner: policy.second,
    entries,
    first,
    second,
    third,
    fourth,
    keys,
    history,
  };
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

function successorCases(given: World): NamedArgs[] {
  const { history, third, fourth, keys, admin } = given;
  const of = (
    name: string,
    successor: Fields,
    extra: Fields = {},
    reachesSignatures = false,
  ): NamedArgs => ({
    name,
    args: {
      ...history(3),
      current: currentOf(third),
      successor,
      successorEntry: entryOf(successor),
      signerPublicKeys: keys,
      ...extra,
    },
    reachesSignatures,
  });
  return [
    of("the next state", currentOf(fourth), {}, true),
    of("the same state again", currentOf(third)),
    of(
      "a state with no signature",
      currentOf(withState(fourth, { signature: "c2ln" })),
    ),
    of("a signer whose key is not given", currentOf(fourth), {
      signerPublicKeys: [given.secondSigner],
    }),
    of("a signer given twice", currentOf(fourth), {
      signerPublicKeys: [admin, admin],
    }),
    of(
      "another payload",
      currentOf(fourth, { currentPayload: { ciphertext: "other" } }),
      {},
      true,
    ),
    of(
      "envelopes of another state",
      currentOf(fourth, envelopesOf(fourth, { stateHash: OTHER_HASH })),
      {},
      true,
    ),
    of(
      "a state with no signature beside another payload",
      currentOf(withState(fourth, { signature: "c2ln" }), {
        currentPayload: { ciphertext: "other" },
      }),
    ),
  ];
}

/** A group of an external authority's admins, whose last state cites head 3. */
async function citedHistory(given: World) {
  const cite = (version: number): ChainStep => ({
    projection: [],
    externalAuthority: authorityHead(version),
  });
  const heads = [authorityHead(2), authorityHead(3), authorityHead(4)];
  const authority = authorityOf(heads, ["user-admin"]);
  const ahead = await given.signed(cite(3), cite(3), cite(4));
  const behind = await given.signed(cite(3), cite(3), cite(2));
  const [, second, later] = ahead;
  const earlier = behind[2];
  if (!second || !later || !earlier) throw new Error("missing entry");
  const history = {
    input: GROUP,
    pages: [
      {
        entries: ahead.slice(0, 2).map(chainEntry),
        signerPublicKeys: given.keys,
        externalAuthority: authority,
      },
    ],
  };
  return { history, authority, second, later, earlier };
}

async function authorityCases(given: World): Promise<NamedArgs[]> {
  const { history, authority, second, later, earlier } =
    await citedHistory(given);
  const of = (name: string, successor: Fields, extra: Fields): NamedArgs => ({
    name,
    args: {
      ...history,
      current: currentOf(second),
      successor,
      successorEntry: entryOf(successor),
      signerPublicKeys: given.keys,
      ...extra,
    },
  });
  return [
    of("a successor that cites a later head", currentOf(later), {
      externalAuthority: authority,
    }),
    of("a successor that cites an authority not given", currentOf(later), {}),
    of("a successor that cites an earlier head", currentOf(earlier), {
      externalAuthority: authority,
    }),
  ];
}

/** Mutations of a group whose history has cited an external authority. */
async function citedMutationCases(given: World): Promise<NamedArgs[]> {
  const { history, second } = await citedHistory(given);
  const under = (name: string, version: number): NamedArgs => ({
    name,
    args: {
      ...history,
      current: currentOf(second),
      artifacts: currentOf(second),
      signerUserId: "user-admin",
      externalAuthority: {
        currentHead: authorityHead(version),
        states: authorityOf(
          [authorityHead(2), authorityHead(3), authorityHead(4)],
          ["user-admin"],
        ).states,
      },
    },
  });
  return [
    under("a mutation under the head the history cited last", 3),
    under("a mutation under a later head than the history cited", 4),
    under("a mutation under an earlier head than the history cited", 2),
  ];
}

async function mutationCases(given: World): Promise<NamedArgs[]> {
  const { history, third, second } = given;
  const of = (name: string, extra: Fields, artifacts = currentOf(third)) => ({
    name,
    args: { ...history(3), current: currentOf(third), artifacts, ...extra },
  });
  const heads = [authorityHead(3), authorityHead(4)];
  const authority = authorityOf(heads, ["user-x"]);
  const organization = await given.signed({
    principalType: "organization",
    envelopes: [ADMIN_ENVELOPE],
  });
  const [org] = organization;
  if (!org) throw new Error("missing entry");
  return [
    of("an admin's mutation", { signerUserId: "user-admin" }),
    of("a member's mutation", { signerUserId: "user-b" }),
    of("a stranger's mutation", { signerUserId: "user-x" }),
    of("an authority admin's mutation", {
      signerUserId: "user-x",
      externalAuthority: authority,
    }),
    of("a mutation by one who is no admin of the authority", {
      signerUserId: "user-y",
      externalAuthority: authority,
    }),
    of("a mutation under an authority that holds its head twice", {
      signerUserId: "user-x",
      externalAuthority: {
        currentHead: authorityHead(3),
        states: [...authority.states, ...authority.states],
      },
    }),
    of(
      "a mutation of an earlier state's artifacts",
      { signerUserId: "user-admin" },
      currentOf(second),
    ),
    of(
      "a mutation with another payload",
      { signerUserId: "user-admin" },
      currentOf(third, { currentPayload: { ciphertext: "other" } }),
    ),
    of(
      "a stranger's mutation with another payload",
      { signerUserId: "user-x" },
      currentOf(third, { currentPayload: { ciphertext: "other" } }),
    ),
    {
      name: "an organization's mutation",
      args: {
        input: { principalId: "group-1", principalType: "organization" },
        pages: [
          {
            entries: organization.map(chainEntry),
            signerPublicKeys: given.keys,
          },
        ],
        current: currentOf(org),
        artifacts: currentOf(org),
        signerUserId: "user-admin",
      },
    },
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
    successor: [...successorCases(given), ...(await authorityCases(given))],
    mutation: [
      ...(await mutationCases(given)),
      ...(await citedMutationCases(given)),
    ],
    bundle: await bundleCases(given),
  };
}
