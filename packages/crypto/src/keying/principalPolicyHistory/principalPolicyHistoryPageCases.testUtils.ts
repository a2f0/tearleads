import { isPlainObject } from "@tearleads/validators/isPlainObject";
import {
  signatureCases,
  signerKeyCases,
} from "../principalPolicy/principalPolicySignatureCases.testUtils";
import { structuralCases } from "../principalPolicy/principalPolicyStructuralCases.testUtils";
import {
  ADMIN,
  ADMIN_B,
  authorityHead,
  authorityOf,
  MEMBER_B,
  type NamedArgs,
  policyWorld,
  withState,
} from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  chainEntry,
  member,
  type VectorEntry,
  type VectorSignerKey,
} from "../principalPolicy/principalPolicyVectors.testFixtures";

/*
 * The history pages the vector tests record: every policy chain the chain
 * vectors hold, appended as one page and as a page for each state, and the
 * pages only a history verifier is asked about.
 */

type Fields = Record<string, unknown>;

function textOr(value: unknown, otherwise: string): string {
  return typeof value === "string" ? value : otherwise;
}

/** The entries of a snapshot, oldest first, whatever its chain holds. */
function entriesOf(snapshot: Fields): unknown[] {
  const { previousStates, currentState, currentProjection, currentGrants } =
    snapshot;
  return [
    ...(Array.isArray(previousStates) ? previousStates : []),
    {
      state: currentState,
      projection: currentProjection,
      grants: currentGrants,
    },
  ];
}

/**
 * A chain vector's arguments as a history vector's: the principal its
 * current state names, and its entries in `pages`.
 */
function historyArgs(
  args: Fields,
  paged: (entries: unknown[]) => unknown[][],
): { input: Fields; pages: Fields[] } {
  const { snapshot, signerPublicKeys, externalAuthority } = args;
  if (!isPlainObject(snapshot)) throw new Error("a chain vector has a chain");
  const { currentState } = snapshot;
  const state: Fields = isPlainObject(currentState) ? currentState : {};
  const { principalId, principalType } = state;
  return {
    input: {
      principalId: textOr(principalId, "group-1"),
      principalType:
        principalType === "organization" ? "organization" : "group",
    },
    pages: paged(entriesOf(snapshot)).map((entries) => ({
      entries,
      signerPublicKeys,
      ...(externalAuthority === undefined ? {} : { externalAuthority }),
    })),
  };
}

/** Each chain as one page, and each chain of several states as a page each. */
export async function chainPageCases(): Promise<NamedArgs[]> {
  const chains = [
    ...(await signerKeyCases()),
    ...(await structuralCases()),
    ...(await signatureCases()),
  ];
  const cases: NamedArgs[] = [];
  for (const { name, args, reachesSignatures } of chains) {
    const whole = historyArgs(args, (entries) => [entries]);
    cases.push({ name, args: whole, reachesSignatures });
    const each = historyArgs(args, (entries) =>
      entries.map((entry) => [entry]),
    );
    if (each.pages.length > 1) {
      cases.push({
        name: `${name}, a page for each state`,
        args: each,
        reachesSignatures,
      });
    }
  }
  return cases;
}

export function headOf(entry: VectorEntry, change: Fields = {}): Fields {
  return {
    principalType: entry.state.principalType,
    principalId: entry.state.principalId,
    version: entry.state.version,
    keyEpoch: entry.state.keyEpoch,
    stateHash: entry.state.stateHash,
    keyFingerprint: entry.state.keyFingerprint,
    ...change,
  };
}

function checkpointOf(entry: VectorEntry, change: Fields = {}): Fields {
  return {
    principalType: entry.state.principalType,
    principalId: entry.state.principalId,
    version: entry.state.version,
    stateHash: entry.state.stateHash,
    ...change,
  };
}

export const GROUP = { principalId: "group-1", principalType: "group" };
export const OTHER_HASH = "ab".repeat(32);

interface Pages {
  readonly keys: readonly VectorSignerKey[];
  readonly authority?: unknown;
}

function page(entries: readonly VectorEntry[], { keys, authority }: Pages) {
  return {
    entries: entries.map(chainEntry),
    signerPublicKeys: keys,
    ...(authority === undefined ? {} : { externalAuthority: authority }),
  };
}

/** One page of every entry, and a page for each. */
function bothWays(
  name: string,
  input: Fields,
  entries: readonly VectorEntry[],
  pages: Pages,
  reachesSignatures = false,
): NamedArgs[] {
  return [
    {
      name,
      args: { input, pages: [page(entries, pages)] },
      reachesSignatures,
    },
    {
      name: `${name}, a page for each state`,
      args: { input, pages: entries.map((entry) => page([entry], pages)) },
      reachesSignatures,
    },
  ];
}

/** Pages checked against the references a verifier retains. */
async function referenceCases(): Promise<NamedArgs[]> {
  const { admin, second, signed } = await policyWorld();
  const keys = [admin, second];
  const entries = await signed(
    {},
    { projection: [ADMIN, MEMBER_B] },
    { projection: [ADMIN, ADMIN_B] },
  );
  const [first, middle, last] = entries;
  if (!first || !middle || !last) throw new Error("missing entry");
  const retaining = (references: readonly Fields[]) => ({
    ...GROUP,
    retainedReferences: references,
  });
  const against = (name: string, references: readonly Fields[]) =>
    bothWays(name, retaining(references), entries, { keys }, true);
  const other = (name: string, change: Fields) =>
    against(`a reference with another ${name}`, [headOf(middle, change)]);
  return [
    ...against("references to two of three states", [
      headOf(last),
      headOf(first),
    ]),
    ...against("a reference past the pages", [headOf(last, { version: 9 })]),
    ...other("state hash", { stateHash: OTHER_HASH }),
    ...other("key epoch", { keyEpoch: 2 }),
    ...other("key fingerprint", { keyFingerprint: OTHER_HASH }),
    ...against("a reference to the first state with another hash", [
      headOf(first, { stateHash: OTHER_HASH }),
      headOf(last),
    ]),
  ];
}

/** Pages checked against a verifier's local checkpoint. */
async function checkpointCases(): Promise<NamedArgs[]> {
  const { admin, signed } = await policyWorld();
  const keys = [admin];
  const entries = await signed({}, {}, {});
  const [first, middle, last] = entries;
  if (!first || !middle || !last) throw new Error("missing entry");
  const against = (name: string, checkpoint: Fields | null) =>
    bothWays(
      name,
      { ...GROUP, localCheckpoint: checkpoint },
      entries,
      { keys },
      true,
    );
  return [
    ...against("a checkpoint at the second of three states", {
      ...checkpointOf(middle),
    }),
    ...against("a checkpoint at the last state", checkpointOf(last)),
    ...against("a checkpoint past the pages", {
      ...checkpointOf(last, { version: 9 }),
    }),
    ...against("a checkpoint that is null", null),
    ...against("a checkpoint at the first state with another hash", {
      ...checkpointOf(first, { stateHash: OTHER_HASH }),
    }),
    ...against("a checkpoint at the second state with another hash", {
      ...checkpointOf(middle, { stateHash: OTHER_HASH }),
    }),
    ...against("a checkpoint at the last state with another hash", {
      ...checkpointOf(last, { stateHash: OTHER_HASH }),
    }),
  ];
}

/** Citations of an external authority, from one page to the next. */
async function authorityCases(): Promise<NamedArgs[]> {
  const { admin, second, signed } = await policyWorld();
  const cite = (version: number, principalId?: string) => ({
    projection: [],
    externalAuthority: authorityHead(version, principalId),
  });
  const heads = [authorityHead(2), authorityHead(3), authorityHead(4)];
  const authority = authorityOf(heads, ["user-admin"]);
  const pages = { keys: [admin, second], authority };
  const cited = async (name: string, ...versions: number[]) =>
    bothWays(
      name,
      GROUP,
      await signed(...versions.map((version) => cite(version))),
      pages,
    );
  const bySecond = {
    signerUserId: "user-b",
    signerUserKeyFingerprint: second.signingKeyFingerprint,
  };
  return [
    ...(await cited("citations that advance", 2, 3, 4)),
    ...(await cited("citations that stay", 3, 3, 3)),
    ...(await cited("citations that go back behind one that stays", 3, 3, 2)),
    ...bothWays(
      "a member's states between two citations that go back",
      GROUP,
      await signed(
        { projection: [ADMIN_B], ...bySecond, externalAuthority: null },
        { projection: [ADMIN_B], externalAuthority: authorityHead(3) },
        { projection: [ADMIN_B], ...bySecond },
        { projection: [ADMIN_B], externalAuthority: authorityHead(2) },
      ),
      pages,
    ),
    ...bothWays(
      "a member's states between two citations that advance",
      GROUP,
      await signed(
        { projection: [ADMIN_B], ...bySecond },
        { projection: [ADMIN_B], externalAuthority: authorityHead(3) },
        { projection: [ADMIN_B], ...bySecond },
        { projection: [ADMIN_B], externalAuthority: authorityHead(4) },
      ),
      pages,
    ),
    ...bothWays(
      "citations of an authority that is not given",
      GROUP,
      await signed(cite(2), cite(3)),
      { keys: [admin] },
    ),
  ];
}

/** Which bundle each signer of an accepted state is recorded with. */
async function signerCases(): Promise<NamedArgs[]> {
  const { admin, second, signed } = await policyWorld();
  const keys = [admin, second];
  const bySecond = {
    signerUserId: "user-b",
    signerUserKeyFingerprint: second.signingKeyFingerprint,
  };
  const founder = member("user-admin", "admin", "11");
  const joined = member("user-b", "admin", "22");
  return [
    ...bothWays(
      "an admin who joins and then signs",
      GROUP,
      await signed(
        { projection: [founder] },
        { projection: [founder, joined] },
        { projection: [founder, joined], ...bySecond },
        { projection: [joined], keyEpoch: 2, keyFill: 8, ...bySecond },
      ),
      { keys },
    ),
    ...bothWays(
      "an admin who signs the state that drops them",
      GROUP,
      await signed(
        { projection: [founder, joined] },
        { projection: [joined], keyEpoch: 2, keyFill: 8 },
        { projection: [joined], keyEpoch: 2, keyFill: 8, ...bySecond },
      ),
      { keys },
    ),
    ...bothWays(
      "an external admin and then a member",
      GROUP,
      await signed(
        { projection: [], externalAuthority: authorityHead(3) },
        { projection: [joined], externalAuthority: authorityHead(3) },
        { projection: [joined], ...bySecond },
      ),
      { keys, authority: authorityOf([authorityHead(3)], ["user-admin"]) },
    ),
  ];
}

/** Pages wrong in two ways: which refusal is met first. */
async function orderCases(): Promise<NamedArgs[]> {
  const { admin, second, signed } = await policyWorld();
  const keys = [admin];
  const entries = await signed({}, {}, {});
  const [first, middle, last] = entries;
  if (!first || !middle || !last) throw new Error("missing entry");
  const unsigned = (entry: VectorEntry) =>
    withState(entry, { signature: "c2ln" });
  const changed = withState(last, { principalId: "group-2" });
  const reference = { retainedReferences: [headOf(first, { keyEpoch: 2 })] };
  const checkpoint = {
    localCheckpoint: checkpointOf(first, { stateHash: OTHER_HASH }),
  };
  const laterCheckpoint = {
    localCheckpoint: checkpointOf(last, { stateHash: OTHER_HASH }),
  };
  return [
    ...bothWays(
      "a state with no signature ahead of a state changed after it was hashed",
      GROUP,
      [unsigned(first), middle, changed],
      { keys },
    ),
    ...bothWays(
      "a signer with no key ahead of a state changed after it was hashed",
      GROUP,
      [first, middle, changed],
      { keys: [second] },
    ),
    ...bothWays(
      "a reference with another key epoch ahead of a state changed after it was hashed",
      { ...GROUP, ...reference },
      [first, middle, changed],
      { keys },
    ),
    ...bothWays(
      "a state changed after it was hashed ahead of a reference with another epoch",
      { ...GROUP, retainedReferences: [headOf(last, { keyEpoch: 2 })] },
      [first, withState(middle, { principalId: "group-2" }), last],
      { keys },
    ),
    ...bothWays(
      "a checkpoint with another hash ahead of a state with no signature",
      { ...GROUP, ...checkpoint },
      [first, middle, unsigned(last)],
      { keys },
      true,
    ),
    ...bothWays(
      "a checkpoint with another hash ahead of a state changed after it was hashed",
      { ...GROUP, ...checkpoint },
      [first, middle, changed],
      { keys },
      true,
    ),
    ...bothWays(
      "a checkpoint with another hash behind a reference with another epoch",
      { ...GROUP, ...laterCheckpoint, ...reference },
      entries,
      { keys },
      true,
    ),
    ...bothWays(
      "a state with no signature ahead of a checkpoint with another hash",
      { ...GROUP, ...laterCheckpoint },
      [unsigned(first), middle, last],
      { keys },
      true,
    ),
  ];
}

/** Pages no chain vector holds. */
async function shapeCases(): Promise<NamedArgs[]> {
  const { admin, signed } = await policyWorld();
  const keys = [admin];
  const entries = await signed({}, {});
  const [first, second] = entries;
  if (!first || !second) throw new Error("missing entry");
  const of = (name: string, pages: readonly Fields[]): NamedArgs => ({
    name,
    args: { input: GROUP, pages },
  });
  const one = page([first], { keys });
  return [
    of("a page that starts at the second state", [page([second], { keys })]),
    of("a page given twice", [one, one]),
    of("a page that skips a state", [
      one,
      page(await signed({}, {}, {}).then((all) => all.slice(2)), { keys }),
    ]),
    of("a page with an entry that is null", [
      { entries: [null], signerPublicKeys: keys },
    ]),
    of("a page with an entry that is a number", [
      { entries: [chainEntry(first), 5], signerPublicKeys: keys },
    ]),
    of("a page with an entry that has no state", [
      { entries: [{ projection: [], grants: [] }], signerPublicKeys: keys },
    ]),
    {
      name: "a group's page appended to an organization's verifier",
      args: {
        input: { principalId: "group-1", principalType: "organization" },
        pages: [one],
      },
    },
    {
      name: "a group's page appended to another group's verifier",
      args: {
        input: { principalId: "group-2", principalType: "group" },
        pages: [one],
      },
    },
  ];
}

export async function historyPageCases(): Promise<NamedArgs[]> {
  return [
    ...(await referenceCases()),
    ...(await checkpointCases()),
    ...(await authorityCases()),
    ...(await signerCases()),
    ...(await orderCases()),
    ...(await shapeCases()),
  ];
}
