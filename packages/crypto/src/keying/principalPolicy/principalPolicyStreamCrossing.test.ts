import { afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { verifyPrincipalPolicyCurrent } from "../principalPolicyCurrent/principalPolicyCurrent";
import { verifyPrincipalPolicyBundleAgainstHistory } from "../principalPolicyHistory/principalPolicyBundleHistory";
import { createPrincipalPolicyHistoryVerifier } from "../principalPolicyHistory/principalPolicyHistory";
import { createPrincipalHistoryIndexProof } from "../principalPolicyHistory/principalPolicyHistoryIndex";
import { verifyPrincipalPolicyHistoryReferences } from "../principalPolicyHistory/principalPolicyHistoryReferences";
import {
  historyHead,
  verifiedHistoryOf,
} from "../principalPolicyHistory/principalPolicyHistoryTestFixtures";
import { normalizePrincipalPolicyStateChainEntry } from "./principalPolicyChainEntry";
import { chunkLimit } from "./principalPolicyStreamCrossing";
import { expectVerificationError } from "./principalPolicyTestFixtures";
import {
  authorityHead,
  policyWorld,
} from "./principalPolicyVectorCases.testFixtures";
import {
  bundleOf,
  chainEntry,
  envelopeOf,
  member,
  signerPublicKeyOf,
  type VectorEntry,
  withPolicySignaturesSaidTo,
} from "./principalPolicyVectors.testFixtures";

let world: Awaited<ReturnType<typeof policyWorld>>;

beforeAll(async () => {
  world = await policyWorld();
});

afterEach(() => {
  mock.restore();
});

async function verifiedHistory(entries: readonly VectorEntry[]) {
  const { history, indexNodes } = await verifiedHistoryOf(entries, world.admin);
  return {
    history,
    nodes: new Map(indexNodes.map((node) => [node.hash, node])),
  };
}

test("an oversized current projection verifies through Rust streaming", async () => {
  const projection = [
    member("user-admin", "admin"),
    ...Array.from({ length: 4_500 }, (_, index) =>
      member(`member-${String(index).padStart(5, "0")}`),
    ),
  ];
  const envelopes = [envelopeOf("user-admin")];
  const [first, second] = await world.signed(
    { projection, envelopes },
    { projection, envelopes },
  );
  if (!first || !second) throw new Error("missing entries");

  // Full 4,501-member projection exceeds 512 KiB on its own.
  expect(JSON.stringify(projection).length).toBeGreaterThan(512 * 1024);

  const { history } = await verifiedHistory([first, second]);

  // Build valid envelopes for every member only when checking current/bundle
  // would take ~30 MB; verify projection-root + membership-root mismatch check
  // with mismatched envelopes and verify detached projection streaming directly.
  const current = bundleOf([second]);
  const { previousStates: _, ...currentArtifacts } = current;

  const verifyCurrentSpy = spyOn(
    principalKeyingClient,
    "verifyPrincipalPolicyCurrent",
  );
  const stepSpy = spyOn(principalKeyingClient, "stepPrincipalPolicy");

  // Detached projection streams cleanly; envelopes for only 1 of 4,501 members
  // triggers the exact member-envelopes vs projection hash_mismatch in Rust.
  const mismatchedEnvelopes = await verifyPrincipalPolicyCurrent({
    current: currentArtifacts,
    history,
  });
  expectVerificationError(mismatchedEnvelopes, "hash_mismatch");
  expect(!mismatchedEnvelopes.ok && mismatchedEnvelopes.error.message).toBe(
    "principal policy member envelopes do not match current projection",
  );
  expect(verifyCurrentSpy).toHaveBeenCalledTimes(1);
  expect(stepSpy.mock.calls.length).toBeGreaterThan(1);
});

test("an oversized external authority is streamed, and refused whole if a part of it is invalid", async () => {
  const head = authorityHead(2);
  // No member of the group is an admin, so the authority is what admits.
  const [governed] = await world.signed({
    projection: [],
    externalAuthority: head,
  });
  const [governing] = await world.signed({});
  if (!governed || !governing) throw new Error("missing entries");
  const others = Array.from({ length: 15_000 }, (_, index) =>
    member(`auth-${String(index).padStart(5, "0")}`),
  );
  const append = async (entry: VectorEntry, projection: readonly unknown[]) => {
    const { value } = await withPolicySignaturesSaidTo(true, () =>
      createPrincipalPolicyHistoryVerifier({
        principalType: "group",
        principalId: entry.state.principalId,
      }).append({
        entries: [chainEntry(entry)],
        signerPublicKeys: [signerPublicKeyOf(world.admin)],
        externalAuthority: {
          currentHead: head,
          states: [{ head, projection }],
        } as never,
      }),
    );
    return value;
  };
  const admin = member("user-admin", "admin");
  const malformed = { userId: 42, role: "admin" };

  const stepSpy = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  expect((await append(governed, [...others, admin])).ok).toBe(true);
  expect(stepSpy.mock.calls.length).toBeGreaterThan(1);
  expectVerificationError(await append(governed, others), "unauthorized");

  // That holds too for a group whose own admin signs, and cites no authority.
  for (const entry of [governed, governing]) {
    const refused = await append(entry, [...others, admin, malformed]);
    expectVerificationError(refused, "invalid_shape");
    expect(!refused.ok && refused.error.message).toBe(
      "principal policy external authority is invalid",
    );
  }
  expect((await append(governing, [...others, admin])).ok).toBe(true);
});

test("oversized history reference and bundle history preserve exact refusal ordering", async () => {
  const largeProjection = [
    member("user-admin", "admin"),
    ...Array.from({ length: 4_500 }, (_, index) =>
      member(`member-${String(index).padStart(5, "0")}`),
    ),
  ];
  const [first, second] = await world.signed(
    { projection: largeProjection, envelopes: [envelopeOf("user-admin")] },
    { keyEpoch: 2, keyFill: 2, envelopes: [envelopeOf("user-admin")] },
  );
  if (!first || !second) throw new Error("missing entries");
  const { history, nodes } = await verifiedHistory([first, second]);

  // Verify bundle history where previousStates[0] has >4,500 members (>512 KiB).
  const bundleSpy = spyOn(
    principalKeyingClient,
    "verifyPrincipalPolicyBundleHistory",
  );
  const stepSpy = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  const verifiedBundle = await verifyPrincipalPolicyBundleAgainstHistory({
    bundle: bundleOf([first, second]),
    history,
  });
  if (!verifiedBundle.ok) throw verifiedBundle.error;
  expect(verifiedBundle.value.history?.length).toBe(2);
  expect(verifiedBundle.value.history?.[0]?.projection.length).toBe(4_501);
  expect(bundleSpy.mock.calls.length).toBe(2);
  expect(stepSpy.mock.calls.length).toBeGreaterThan(1);

  // An earlier inline reference with a bad proof refuses before a later
  // oversized reference with a malformed projection is even streamed.
  const proof1 = await createPrincipalHistoryIndexProof({
    rootHash: history.indexRootHash,
    treeSize: 2,
    version: 1,
    readNode: async (hash) => nodes.get(hash) ?? null,
  });
  const proof2 = await createPrincipalHistoryIndexProof({
    rootHash: history.indexRootHash,
    treeSize: 2,
    version: 2,
    readNode: async (hash) => nodes.get(hash) ?? null,
  });
  stepSpy.mockClear();
  const orderedRefusal = await verifyPrincipalPolicyHistoryReferences({
    history,
    references: [
      {
        reference: historyHead(second.state),
        entry: chainEntry(second),
        proof: { ...proof2, leafIndex: 0 },
      },
      {
        reference: historyHead(first.state),
        entry: {
          ...chainEntry(first),
          projection: [{ userId: 7, role: "admin" } as never],
        },
        proof: proof1,
      },
    ],
  });
  expectVerificationError(orderedRefusal, "object_mismatch");
  expect(stepSpy).not.toHaveBeenCalled();

  // An oversized stateHash on a detached entry still refuses as hash_mismatch.
  await expect(
    normalizePrincipalPolicyStateChainEntry({
      ...chainEntry(first),
      state: { ...first.state, stateHash: "a".repeat(600_000) },
    }),
  ).rejects.toMatchObject({
    code: "hash_mismatch",
    message: "principal policy state hash does not match signed state",
  });
});

const weighing = (...weights: number[]) =>
  weights.map((weight) => ({ weight }));

test("a request takes entries up to its count", () => {
  expect(chunkLimit(weighing(1, 1, 1), 2, 100)).toBe(2);
  expect(chunkLimit(weighing(1, 1), 2, 100)).toBe(2);
  expect(chunkLimit(weighing(1), 2, 100)).toBe(1);
  expect(chunkLimit([], 2, 100)).toBe(0);
});

test("a request takes entries up to its text budget", () => {
  expect(chunkLimit(weighing(4, 6, 1), 10, 10)).toBe(2);
  expect(chunkLimit(weighing(4, 7, 1), 10, 10)).toBe(1);
});

test("a request takes an entry longer than the text budget alone", () => {
  expect(chunkLimit(weighing(11, 1), 10, 10)).toBe(1);
});
