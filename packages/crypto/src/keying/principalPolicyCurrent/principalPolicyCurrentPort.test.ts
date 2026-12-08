import { afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { expectVerificationError } from "../principalPolicy/principalPolicyTestFixtures";
import {
  authorityHead,
  authorityOf,
  type ChainStep,
  policyWorld,
  withState,
} from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  bundleOf,
  chainEntry,
  envelopeOf,
  member,
  publicKeyOf,
  type VectorEntry,
  withPolicySignaturesSaidTo,
} from "../principalPolicy/principalPolicyVectors.testFixtures";
import { verifyPrincipalPolicyBundleAgainstHistory } from "../principalPolicyHistory/principalPolicyBundleHistory";
import { createPrincipalPolicyHistoryVerifier } from "../principalPolicyHistory/principalPolicyHistory";
import { resolvePrincipalHistoryIndexProof } from "../principalPolicyHistory/principalPolicyHistoryIndex";
import { historyHead } from "../principalPolicyHistory/principalPolicyHistoryTestFixtures";
import { verifyPrincipalPolicyCurrent } from "./principalPolicyCurrent";
import { verifyPrincipalPolicyCurrentMutation } from "./principalPolicyCurrentMutation";
import { verifyPrincipalPolicyCurrentSuccessor } from "./principalPolicyCurrentSuccessor";

/*
 * What the current-policy, bundle-history, and index-proof ports do where
 * their vectors cannot say: inputs longer than a keying request, inputs
 * that cannot cross at all, and answers the core could not have meant.
 */

const GROUP = { principalId: "group-1", principalType: "group" } as const;
const STATES = 70;

let world: Awaited<ReturnType<typeof policyWorld>>;

beforeAll(async () => {
  world = await policyWorld();
});

afterEach(() => {
  mock.restore();
});

/** A step signed at a minute of its own: a chain may be longer than an hour. */
function steps(count: number, step: ChainStep = {}): ChainStep[] {
  return Array.from({ length: count }, (_, index) => ({
    ...step,
    signed: {
      signedAt: `2026-04-26T${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00.000Z`,
    },
  }));
}

/** The history a verifier issues for `entries`, and the index nodes it made. */
async function historyOf(entries: readonly VectorEntry[]) {
  const verifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: appended } = await withPolicySignaturesSaidTo(true, () =>
    verifier.append({
      entries: entries.map(chainEntry),
      signerPublicKeys: [
        {
          userId: world.admin.userId,
          signingKeyFingerprint: world.admin.signingKeyFingerprint,
          signingPublicKey: publicKeyOf(world.admin),
        },
      ],
    }),
  );
  if (!appended.ok) throw appended.error;
  const last = entries.at(-1);
  if (!last) throw new Error("missing entry");
  const finished = verifier.finish(historyHead(last.state));
  if (!finished.ok) throw finished.error;
  return { history: finished.value, nodes: appended.value.indexNodes, last };
}

function currentOf(entry: VectorEntry) {
  const { previousStates: _, ...current } = bundleOf([entry]);
  return current;
}

test("artifacts with more envelopes than a request carries are verified in core via streaming", async () => {
  const members = Array.from({ length: 100 }, (_, index) =>
    member(`user-${String(index).padStart(3, "0")}`),
  );
  const projection = [member("user-admin", "admin"), ...members];
  const envelopes = projection.map(({ userId }) => envelopeOf(userId));
  const [earlier, entry] = await world.signed(
    { projection, envelopes },
    { projection, envelopes },
  );
  if (!earlier || !entry) throw new Error("missing entry");
  const { history } = await historyOf([earlier, entry]);
  const crossed = spyOn(principalKeyingClient, "verifyPrincipalPolicyCurrent");
  const stepped = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  const current = await verifyPrincipalPolicyCurrent({
    current: currentOf(entry),
    history,
  });
  if (!current.ok) throw current.error;
  expect(current.value.projection.length).toBe(101);
  expect(crossed.mock.calls.length).toBe(1);
  expect(stepped.mock.calls.length).toBeGreaterThan(1);
  // A member's envelope gone: the same refusal the core gives a short one.
  const fewer = currentOf(entry);
  expectVerificationError(
    await verifyPrincipalPolicyCurrent({
      current: {
        ...fewer,
        currentMemberEnvelopes: {
          ...fewer.currentMemberEnvelopes,
          envelopes: envelopes.slice(1),
        },
      },
      history,
    }),
    "hash_mismatch",
  );
  // The state before the history's current one is not the current one.
  const stale = await verifyPrincipalPolicyCurrent({
    current: currentOf(earlier),
    history,
  });
  expectVerificationError(stale, "hash_mismatch");
  expect(!stale.ok && stale.error.message).toBe(
    "current principal policy does not match verified history",
  );
  // A mutation by a stranger is refused there too.
  expectVerificationError(
    await verifyPrincipalPolicyCurrentMutation({
      current: currentOf(entry),
      policy: current.value,
      signerUserId: "user-x",
    }),
    "unauthorized",
  );
  // An authority's admin may mutate; under an authority whose current head
  // is no group's head, no one may, as the core refuses it.
  const head = authorityHead(3);
  const authority = authorityOf([head], ["user-x"]);
  const byAuthority = (externalAuthority: unknown) =>
    verifyPrincipalPolicyCurrentMutation({
      current: currentOf(entry),
      policy: current.value,
      signerUserId: "user-x",
      externalAuthority: externalAuthority as never,
    });
  const authorized = await byAuthority(authority);
  if (!authorized.ok) throw authorized.error;
  // Oversized external authority (>512 KiB projection) compacts through core.
  const largeAuthorityProjection = [
    member("user-x", "admin"),
    ...Array.from({ length: 4_500 }, (_, index) =>
      member(`auth-${String(index).padStart(5, "0")}`),
    ),
  ];
  const oversizedAuthority = await byAuthority({
    currentHead: head,
    states: [{ head, projection: largeAuthorityProjection }],
  });
  if (!oversizedAuthority.ok) throw oversizedAuthority.error;
  for (const change of [{ principalType: "organization" }, { version: 0 }]) {
    const other = { ...head, ...change };
    const refused = await byAuthority({
      currentHead: other,
      states: [{ ...authority.states[0], head: other }],
    });
    expectVerificationError(refused, "invalid_shape");
    expect(!refused.ok && refused.error.message).toBe(
      "principal policy external authority is invalid",
    );
  }
  expect(crossed.mock.calls.length).toBeGreaterThanOrEqual(7);

  // A signer that is no text, and a payload longer than a request, both cross
  // into core (with payload streamed through StepPrincipalPolicy) and are refused.
  const [small] = await world.signed({ envelopes: [envelopeOf("user-admin")] });
  if (!small) throw new Error("missing entry");
  const short = await historyOf([small]);
  const issued = await verifyPrincipalPolicyCurrent({
    current: currentOf(small),
    history: short.history,
  });
  if (!issued.ok) throw issued.error;
  // On artifacts that do cross, the core refuses the same authority.
  crossed.mockClear();
  const organization = { ...head, principalType: "organization" };
  const underOrganization = await verifyPrincipalPolicyCurrentMutation({
    current: currentOf(small),
    policy: issued.value,
    signerUserId: "user-x",
    externalAuthority: {
      currentHead: organization,
      states: [{ ...authority.states[0], head: organization }],
    } as never,
  });
  expectVerificationError(underOrganization, "invalid_shape");
  expect(!underOrganization.ok && underOrganization.error.message).toBe(
    "principal policy external authority is invalid",
  );
  expect(crossed.mock.calls.length).toBe(1);
  crossed.mockClear();
  for (const signerUserId of [5, "user-\ud800"]) {
    expectVerificationError(
      await verifyPrincipalPolicyCurrentMutation({
        current: currentOf(small),
        policy: issued.value,
        signerUserId: signerUserId as string,
      }),
      "unauthorized",
    );
  }
  expectVerificationError(
    await verifyPrincipalPolicyCurrent({
      current: {
        ...currentOf(small),
        currentPayload: { ciphertext: "p".repeat(600_000) },
      },
      history: short.history,
    }),
    "hash_mismatch",
  );
  expect(crossed.mock.calls.length).toBe(3);

  // A successor with more envelopes than a request carries is linked and
  // signature-checked as a history page, and its artifacts checked in core.
  const first = await historyOf([earlier]);
  const prior = await verifyPrincipalPolicyCurrent({
    current: currentOf(earlier),
    history: first.history,
  });
  if (!prior.ok) throw prior.error;
  const signerPublicKeys = [
    {
      userId: world.admin.userId,
      signingKeyFingerprint: world.admin.signingKeyFingerprint,
      signingPublicKey: publicKeyOf(world.admin),
    },
  ];
  const succeed = (current: ReturnType<typeof currentOf>) =>
    withPolicySignaturesSaidTo(true, () =>
      verifyPrincipalPolicyCurrentSuccessor({
        previous: prior.value,
        current,
        signerPublicKeys,
      }),
    );
  crossed.mockClear();
  const { value: successor } = await succeed(currentOf(entry));
  if (!successor.ok) throw successor.error;
  expect(successor.value.version).toBe(2);
  const { value: substituted } = await succeed({
    ...currentOf(entry),
    currentPayload: { ciphertext: "other" },
  });
  expectVerificationError(substituted, "hash_mismatch");
  expect(crossed.mock.calls.length).toBe(2);
  crossed.mockRestore();
});

test("a bundle longer than a keying request is held to its history in runs", async () => {
  const enveloped = { envelopes: [envelopeOf("user-admin")] };
  const entries = await world.signed(...steps(STATES, enveloped));
  const { history } = await historyOf(entries);
  const ask = principalKeyingClient.verifyPrincipalPolicyBundleHistory.bind(
    principalKeyingClient,
  );
  const crossed = spyOn(
    principalKeyingClient,
    "verifyPrincipalPolicyBundleHistory",
  );
  const verified = await verifyPrincipalPolicyBundleAgainstHistory({
    bundle: bundleOf(entries),
    history,
  });
  const runs = crossed.mock.calls.map(([request]) => request?.more);
  if (!verified.ok) throw verified.error;
  expect(verified.value.history?.length).toBe(STATES);
  expect(runs.length).toBeGreaterThan(1);
  expect(runs).toEqual([...runs.slice(0, -1).map(() => true), false]);

  // Another state at one version of the last run: the index is not the
  // history's. A fork of the chain there has other hashes from then on.
  const fork = await world.signed(
    ...steps(STATES, enveloped).map((step, index) =>
      index >= STATES - 2 ? { ...step, payloadCiphertext: "other" } : step,
    ),
  );
  const forked = bundleOf(entries);
  const swapped = fork[STATES - 2];
  if (!swapped) throw new Error("missing entry");
  expectVerificationError(
    await verifyPrincipalPolicyBundleAgainstHistory({
      bundle: {
        ...forked,
        previousStates: forked.previousStates.map((entry, index) =>
          index === STATES - 2 ? chainEntry(swapped) : entry,
        ),
      },
      history,
    }),
    "hash_mismatch",
  );

  // A previous state whose signature is longer than one crosses detached into
  // core: the bundle is held to the history in core, and refused.
  crossed.mockClear();
  const [first] = entries;
  if (!first) throw new Error("missing entry");
  expectVerificationError(
    await verifyPrincipalPolicyBundleAgainstHistory({
      bundle: {
        ...forked,
        previousStates: forked.previousStates.map((entry, index) =>
          index === 0
            ? chainEntry(withState(first, { signature: "A".repeat(7_000) }))
            : entry,
        ),
      },
      history,
    }),
    "hash_mismatch",
  );
  expect(crossed.mock.calls.length).toBeGreaterThan(0);

  // An answer for the last run as for one another follows is no acceptance.
  crossed.mockRestore();
  const tampered = spyOn(
    principalKeyingClient,
    "verifyPrincipalPolicyBundleHistory",
  ).mockImplementation((request) => {
    const answer = ask(request);
    return answer.outcome.case === "value"
      ? { ...answer, outcome: { case: "pending", value: answer.outcome.value } }
      : answer;
  });
  const answered = await verifyPrincipalPolicyBundleAgainstHistory({
    bundle: bundleOf(entries),
    history,
  });
  tampered.mockRestore();
  if (answered.ok) throw new Error("the bundle was accepted");
  expect(answered.error.message).toBe(
    "@tearleads/core answered a bundle history run as another run of it",
  );
});

test("a proof is walked a node a level, and the store's answers are judged by the core", async () => {
  const entries = await world.signed(...steps(13));
  const { history, nodes } = await historyOf(entries);
  const store = new Map<string, unknown>(
    nodes.map((node) => [node.hash, node]),
  );
  const walks = spyOn(
    principalKeyingClient,
    "resolvePrincipalHistoryIndexProof",
  );
  const resolve = async (version: number) => {
    const asked: string[] = [];
    const proof = await resolvePrincipalHistoryIndexProof({
      rootHash: history.indexRootHash,
      treeSize: 13,
      version,
      readNode: async (hash) => {
        asked.push(hash);
        return (store.get(hash) ?? null) as never;
      },
    }).catch((error: unknown) => error);
    return { asked, proof };
  };
  // The path, then the proof: two crossings whatever the tree's depth.
  const sixth = await resolve(6);
  expect(walks.mock.calls.length).toBe(2);
  expect(sixth.asked.length).toBe(4);
  expect(sixth.asked[0]).toBe(history.indexRootHash);
  walks.mockRestore();

  // A node whose child is no text ends the walk there, and is refused.
  const top = store.get(history.indexRootHash) as Record<string, string>;
  store.set(history.indexRootHash, { ...top, leftHash: { length: 64 } });
  const objected = await resolve(6);
  expect(objected.asked.length).toBe(1);
  expect(objected.proof).toMatchObject({
    code: "invalid_shape",
    message: "principal history index node.leftHash must be a string",
  });
  // Text far longer than a hash is refused as text that is no hash.
  store.set(history.indexRootHash, { ...top, leftHash: "a".repeat(1 << 20) });
  expect((await resolve(6)).proof).toMatchObject({
    code: "hash_mismatch",
    message:
      "principal history index node.leftHash must be a 64-character lowercase hex hash",
  });
  // A node under another hash than was asked ends the walk: the store is
  // never asked for what such a node names.
  store.set(history.indexRootHash, { ...top, hash: "ab".repeat(32) });
  const misnamed = await resolve(6);
  expect(misnamed.asked).toEqual([history.indexRootHash]);
  expect(misnamed.proof).toMatchObject({ code: "missing_dependency" });
  // So does one whose other child is no hash, and it is refused for it.
  store.set(history.indexRootHash, { ...top, rightHash: "x".repeat(70) });
  const other = await resolve(6);
  expect(other.asked.length).toBe(1);
  expect(other.proof).toMatchObject({
    code: "hash_mismatch",
    message:
      "principal history index node.rightHash must be a 64-character lowercase hex hash",
  });
  // A store that answers with no object holds no node.
  store.set(history.indexRootHash, "node");
  expect((await resolve(6)).proof).toMatchObject({
    code: "missing_dependency",
  });
});
