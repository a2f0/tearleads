import { afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { expectVerificationError } from "../principalPolicy/principalPolicyTestFixtures";
import {
  type ChainStep,
  policyWorld,
  withState,
} from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  chainEntry,
  member,
  publicKeyOf,
  type VectorEntry,
  withPolicySignaturesSaidTo,
} from "../principalPolicy/principalPolicyVectors.testFixtures";
import {
  createPrincipalPolicyHistoryVerifier,
  createPrincipalPolicyHistoryVerifierWithin,
} from "./principalPolicyHistory";
import {
  appendPrincipalHistoryIndex,
  createPrincipalHistoryIndexProof,
} from "./principalPolicyHistoryIndex";
import { verifyPrincipalPolicyHistoryReferences } from "./principalPolicyHistoryReferences";
import { historyHead } from "./principalPolicyHistoryTestFixtures";
import type { PrincipalPolicyHistoryPage } from "./principalPolicyHistoryTypes";

/*
 * What the history port does where its vectors cannot say: a page longer
 * than a keying request, a page that cannot cross at all, and an answer the
 * core could not have meant.
 */

const GROUP = { principalId: "group-1", principalType: "group" } as const;
/** States enough that a page of them is longer than one keying request. */
const STATES = 70;

let world: Awaited<ReturnType<typeof policyWorld>>;
let entries: readonly VectorEntry[];

/** A step signed at a minute of its own: a chain may be longer than an hour. */
function steps(count: number, step: ChainStep = {}): ChainStep[] {
  return Array.from({ length: count }, (_, index) => {
    const hour = String(Math.floor(index / 60)).padStart(2, "0");
    const minute = String(index % 60).padStart(2, "0");
    return {
      ...step,
      signed: { signedAt: `2026-04-26T${hour}:${minute}:00.000Z` },
    };
  });
}

beforeAll(async () => {
  world = await policyWorld();
  entries = await world.signed(...steps(STATES));
});

afterEach(() => {
  mock.restore();
});

function pageOf(given: readonly VectorEntry[]): PrincipalPolicyHistoryPage {
  return {
    entries: given.map(chainEntry),
    signerPublicKeys: [
      {
        userId: world.admin.userId,
        signingKeyFingerprint: world.admin.signingKeyFingerprint,
        signingPublicKey: publicKeyOf(world.admin),
      },
    ],
  };
}

function watchPages() {
  return spyOn(principalKeyingClient, "verifyPrincipalPolicyHistoryPage");
}

test("a page longer than a keying request is verified by the core in runs", async () => {
  const crossed = watchPages();
  const verifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: appended, asked } = await withPolicySignaturesSaidTo(
    true,
    () => verifier.append(pageOf(entries)),
  );
  const runs = crossed.mock.calls.map(([request]) => request?.more);
  if (!appended.ok) throw appended.error;
  // Every run but the page's last says another follows.
  expect(runs.length).toBeGreaterThan(1);
  expect(runs).toEqual([...runs.slice(0, -1).map(() => true), false]);
  // Each state's signature was checked once, as one history.
  expect(asked.length).toBe(STATES);
  // The index is the one the states make appended one page at a time.
  const index = await appendPrincipalHistoryIndex(
    [],
    entries.map((entry) => entry.state),
  );
  expect(appended.value).toEqual({
    throughVersion: STATES,
    indexRootHash: index.rootHash ?? "",
    indexNodes: [...index.nodes],
  });
  const last = entries.at(-1);
  if (!last) throw new Error("missing entry");
  const finished = verifier.finish(historyHead(last.state));
  if (!finished.ok) throw finished.error;
  expect(finished.value.signers).toEqual([
    {
      userId: "user-admin",
      signerDeviceId: "root",
      signingKeyFingerprint: world.admin.signingKeyFingerprint,
      identityBundleFingerprint: "ab".repeat(32),
    },
  ]);
});

test("a long page is refused in the order of a short one, and publishes nothing", async () => {
  const [first, ...rest] = entries;
  const last = entries.at(-1);
  if (!first || !last) throw new Error("missing entry");
  const unsigned = withState(first, { signature: "c2ln" });
  const changed = withState(last, { principalId: "group-2" });
  const append = async (page: readonly VectorEntry[], verify = true) => {
    const verifier = createPrincipalPolicyHistoryVerifier(GROUP);
    const { value } = await withPolicySignaturesSaidTo(verify, () =>
      verifier.append(pageOf(page)),
    );
    // A page that is refused leaves its verifier where it was.
    expect(verifier.getLatestAcceptedProjection()).toBeNull();
    return value;
  };
  // A state that cannot be checked in the first run, behind an entry the
  // last run refuses: the entry's refusal comes first.
  expectVerificationError(
    await append([unsigned, ...rest.slice(0, -1), changed]),
    "hash_mismatch",
  );
  // The same state alone refuses the page before any signature is checked.
  const crossed = watchPages();
  const refused = await append([unsigned, ...rest]);
  expect(crossed.mock.calls.length).toBeGreaterThan(1);
  expectVerificationError(refused, "signature_mismatch");
  // Of two states that cannot be checked, in two runs, the first refuses.
  const bySecond = await world.signed(
    ...steps(STATES, {
      projection: [member("user-admin", "admin"), member("user-b", "admin")],
    }).map((step, index) =>
      index === STATES - 1
        ? {
            ...step,
            signerUserId: "user-b",
            signerUserKeyFingerprint: world.second.signingKeyFingerprint,
          }
        : step,
    ),
  );
  const [bySecondFirst, ...bySecondRest] = bySecond;
  if (!bySecondFirst) throw new Error("missing entry");
  // The last state's signer has no key here; the first has no signature.
  expectVerificationError(
    await append([
      withState(bySecondFirst, { signature: "c2ln" }),
      ...bySecondRest,
    ]),
    "signature_mismatch",
  );
  expectVerificationError(await append(bySecond), "missing_dependency");
  // Signatures that do not hold refuse a page every run accepted.
  expectVerificationError(await append(entries, false), "signature_mismatch");
});

test("a page with entries too long to cross inline is verified in core via streaming", async () => {
  const members = Array.from({ length: 4_800 }, (_, index) =>
    member(`user-${String(index).padStart(5, "0")}`),
  );
  const projection = [member("user-admin", "admin", "11"), ...members];
  const [first, second] = await world.signed({ projection }, { projection });
  if (!first || !second) throw new Error("missing entry");
  const crossed = watchPages();
  const stepped = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  const verifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: results } = await withPolicySignaturesSaidTo(
    true,
    async () => [
      await verifier.append(pageOf([first])),
      await verifier.append(pageOf([second])),
    ],
  );
  // Both pages stream through StepPrincipalPolicy and verify in core.
  expect(crossed.mock.calls.length).toBe(2);
  expect(stepped.mock.calls.length).toBeGreaterThan(1);
  stepped.mockClear();
  const [appended] = results;
  if (!appended?.ok) throw new Error("the first page was refused");
  for (const result of results) {
    if (!result.ok) throw result.error;
  }
  expect(verifier.getLatestAcceptedProjection()?.projection.length).toBe(4_801);
  const finished = verifier.finish(historyHead(second.state));
  if (!finished.ok) throw finished.error;
  expect(
    finished.value.signers.map((signer) => signer.identityBundleFingerprint),
  ).toEqual(["11".repeat(32)]);
  // An entry of it selected back streams through StepPrincipalPolicy in core.
  const selections = spyOn(
    principalKeyingClient,
    "verifyPrincipalPolicyHistoryReferences",
  );
  const nodes = new Map(
    results.flatMap((result) =>
      result.ok ? result.value.indexNodes.map((node) => [node.hash, node]) : [],
    ),
  );
  const selected = await verifyPrincipalPolicyHistoryReferences({
    history: finished.value,
    references: [
      {
        reference: historyHead(first.state),
        entry: chainEntry(first),
        proof: await createPrincipalHistoryIndexProof({
          rootHash: finished.value.indexRootHash,
          treeSize: 2,
          version: 1,
          readNode: async (hash) => nodes.get(hash) ?? null,
        }),
      },
    ],
  });
  expect(selections.mock.calls.length).toBe(1);
  expect(stepped.mock.calls.length).toBeGreaterThan(1);
  if (!selected.ok) throw selected.error;
  expect(
    selected.value.retainedEntries.map((entry) => entry.state.version),
  ).toEqual([1, 2]);
});

test("room is never more than a request has, and keys that leave none stream through core", async () => {
  const append = async (room: number, page: readonly VectorEntry[]) => {
    const crossed = watchPages();
    const stepped = spyOn(principalKeyingClient, "stepPrincipalPolicy");
    const verifier = createPrincipalPolicyHistoryVerifierWithin(GROUP, room);
    const { value } = await withPolicySignaturesSaidTo(true, () =>
      verifier.append(pageOf(page)),
    );
    const runs = crossed.mock.calls.length;
    const stepsCount = stepped.mock.calls.length;
    crossed.mockRestore();
    stepped.mockRestore();
    if (!value.ok) throw value.error;
    return { runs, stepsCount, throughVersion: value.value.throughVersion };
  };
  const wide = await append(16 * 1024 * 1024, entries);
  expect(wide.throughVersion).toBe(STATES);
  expect(wide.runs).toBeGreaterThan(1);
  for (const room of [2_000, 2_592]) {
    const narrow = await append(room, entries.slice(0, 3));
    expect(narrow).toMatchObject({ runs: 3, throughVersion: 3 });
    expect(narrow.stepsCount).toBeGreaterThan(0);
  }
});

type PageResponse = ReturnType<
  typeof principalKeyingClient.verifyPrincipalPolicyHistoryPage
>;

/** Appends three states with the core's answer changed by `change`. */
async function appendWithAnswer(
  change: (answer: PageResponse) => PageResponse,
) {
  const ask = principalKeyingClient.verifyPrincipalPolicyHistoryPage.bind(
    principalKeyingClient,
  );
  const crossed = watchPages().mockImplementation((request) =>
    change(ask(request)),
  );
  try {
    const verifier = createPrincipalPolicyHistoryVerifier(GROUP);
    const { value } = await withPolicySignaturesSaidTo(true, () =>
      verifier.append(pageOf(entries.slice(0, 3))),
    );
    expect(verifier.getLatestAcceptedProjection()).toBeNull();
    return value;
  } finally {
    crossed.mockRestore();
  }
}

test("an answer the core could not have meant is never read as acceptance", async () => {
  const message = async (change: (answer: PageResponse) => PageResponse) => {
    const result = await appendWithAnswer(change);
    if (result.ok) throw new Error("the page was accepted");
    return result.error.message;
  };
  const accepted = (answer: PageResponse) => {
    if (answer.outcome.case !== "value") throw new Error("not accepted");
    return answer.outcome.value;
  };
  expect(await message((answer) => ({ ...answer, obligations: [] }))).toBe(
    "@tearleads/core answered for a history page run without its signatures",
  );
  expect(
    await message((answer) => ({
      ...answer,
      obligations: answer.obligations.slice(1),
    })),
  ).toBe(
    "@tearleads/core answered for a history page run without its signatures",
  );
  expect(
    await message((answer) => ({
      ...answer,
      obligations: answer.obligations.map((obligation) => ({
        ...obligation,
        publicKey: new Uint8Array(2592).fill(1),
      })),
    })),
  ).toBe(
    "@tearleads/core answered for a history page run without its signatures",
  );
  expect(
    await message((answer) => ({
      ...answer,
      outcome: { case: "pending", value: accepted(answer) },
    })),
  ).toBe(
    "@tearleads/core answered a history page run as another run of its page",
  );
  expect(
    await message((answer) => ({
      ...answer,
      outcome: { case: undefined },
    })),
  ).toBe("@tearleads/core left a history page run without an answer");
  expect(
    await message((answer) => {
      const { run } = accepted(answer);
      const refusal = answer.obligations[0]?.failure;
      return {
        ...answer,
        outcome: { case: "unsigned", value: { run, refusal } },
      } as PageResponse;
    }),
  ).toBe(
    "@tearleads/core held back an unsigned history page run it named signatures of",
  );
  expect(
    await message((answer) => {
      const value = accepted(answer);
      const run = value.run && {
        ...value.run,
        entries: value.run.entries.slice(1),
      };
      return {
        ...answer,
        outcome: { case: "value", value: { ...value, run } },
      } as PageResponse;
    }),
  ).toBe("@tearleads/core answered for a history page run it was not given");
  expect(
    await message((answer) => {
      const { run } = accepted(answer);
      return {
        ...answer,
        outcome: { case: "value", value: { run } },
      } as PageResponse;
    }),
  ).toBe(
    "@tearleads/core answered without the history index of an accepted run",
  );
});

test("a selection longer than a keying request is checked by the core in order", async () => {
  const verifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: appended } = await withPolicySignaturesSaidTo(true, () =>
    verifier.append(pageOf(entries)),
  );
  if (!appended.ok) throw appended.error;
  const last = entries.at(-1);
  if (!last) throw new Error("missing entry");
  const finished = verifier.finish(historyHead(last.state));
  if (!finished.ok) throw finished.error;
  const history = finished.value;
  const nodes = new Map(
    appended.value.indexNodes.map((node) => [node.hash, node]),
  );
  const selected = async (entry: VectorEntry) => ({
    reference: historyHead(entry.state),
    entry: chainEntry(entry),
    proof: await createPrincipalHistoryIndexProof({
      rootHash: history.indexRootHash,
      treeSize: STATES,
      version: entry.state.version,
      readNode: async (hash) => nodes.get(hash) ?? null,
    }),
  });
  const references = await Promise.all(entries.slice(0, 64).map(selected));
  const ask = principalKeyingClient.verifyPrincipalPolicyHistoryReferences.bind(
    principalKeyingClient,
  );
  const crossed = spyOn(
    principalKeyingClient,
    "verifyPrincipalPolicyHistoryReferences",
  );
  const result = await verifyPrincipalPolicyHistoryReferences({
    history,
    references,
  });
  expect(crossed.mock.calls.length).toBeGreaterThan(1);
  if (!result.ok) throw result.error;
  expect(
    result.value.retainedEntries.map((entry) => entry.state.version),
  ).toEqual([...references.map((item) => item.reference.version), STATES]);

  // A fault in the second request's first item is the selection's refusal.
  const [first] = references;
  const late = references[40];
  if (!first || !late) throw new Error("missing reference");
  // A leaf index of negative zero is the first leaf's, as it always was.
  const zeroth = await verifyPrincipalPolicyHistoryReferences({
    history,
    references: [{ ...first, proof: { ...first.proof, leafIndex: -0 } }],
  });
  if (!zeroth.ok) throw zeroth.error;
  const faulty = references.map((item) =>
    item === late ? { ...item, proof: { ...item.proof, leafIndex: 0 } } : item,
  );
  expectVerificationError(
    await verifyPrincipalPolicyHistoryReferences({
      history,
      references: faulty,
    }),
    "object_mismatch",
  );

  // An answer for other entries than were selected is not read as theirs.
  crossed.mockImplementation((request) => {
    const answer = ask(request);
    if (answer.outcome.case !== "value") return answer;
    const { entries: orders } = answer.outcome.value;
    return {
      ...answer,
      outcome: {
        case: "value",
        value: { ...answer.outcome.value, entries: [...orders, ...orders] },
      },
    };
  });
  const answered = await verifyPrincipalPolicyHistoryReferences({
    history,
    references: [first],
  });
  crossed.mockImplementation(ask);
  if (answered.ok) throw new Error("the selection was accepted");
  expect(answered.error.message).toBe(
    "@tearleads/core answered for history references it was not given",
  );

  // An entry whose signature is longer than one crosses detached into core.
  crossed.mockClear();
  const long = {
    ...first,
    entry: chainEntry(
      withState(entries[0] ?? last, { signature: "A".repeat(7_000) }),
    ),
  };
  expectVerificationError(
    await verifyPrincipalPolicyHistoryReferences({
      history,
      references: [long],
    }),
    "hash_mismatch",
  );
  expect(crossed.mock.calls.length).toBe(1);
});

test("an index of more states than a page is appended in several requests", async () => {
  const many = await world.signed(...steps(129));
  const states = many.map((entry) => entry.state);
  const crossed = spyOn(principalKeyingClient, "appendPrincipalHistoryIndex");
  const whole = await appendPrincipalHistoryIndex([], states);
  expect(crossed.mock.calls.map(([request]) => request?.root)).toEqual([
    false,
    true,
  ]);
  // The same index a page at a time: its frontier, root, and nodes.
  const first = await appendPrincipalHistoryIndex([], states.slice(0, 100));
  const rest = await appendPrincipalHistoryIndex(
    first.frontier,
    states.slice(100),
  );
  expect(whole.frontier).toEqual(rest.frontier);
  expect(whole.rootHash).toBe(rest.rootHash);
  const hashes = whole.nodes.map((node) => node.hash);
  expect(new Set(hashes).size).toBe(hashes.length);
  // 128 nodes join 129 leaves, and the root's path adds none twice.
  expect(
    new Set([...first.nodes, ...rest.nodes].map((node) => node.hash)),
  ).toEqual(new Set([...hashes, ...first.nodes.map((node) => node.hash)]));
});
