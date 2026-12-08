import { afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { verifyPrincipalPolicyCurrent } from "../principalPolicyCurrent/principalPolicyCurrent";
import { verifyPrincipalPolicyCurrentMutation } from "../principalPolicyCurrent/principalPolicyCurrentMutation";
import { verifyPrincipalPolicyBundleAgainstHistory } from "../principalPolicyHistory/principalPolicyBundleHistory";
import { createPrincipalPolicyHistoryVerifier } from "../principalPolicyHistory/principalPolicyHistory";
import { createPrincipalHistoryIndexProof } from "../principalPolicyHistory/principalPolicyHistoryIndex";
import { verifyPrincipalPolicyHistoryReferences } from "../principalPolicyHistory/principalPolicyHistoryReferences";
import { historyHead } from "../principalPolicyHistory/principalPolicyHistoryTestFixtures";
import { normalizePrincipalPolicyStateChainEntry } from "./principalPolicyChainEntry";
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
  publicKeyOf,
  type VectorEntry,
  withPolicySignaturesSaidTo,
} from "./principalPolicyVectors.testFixtures";

const GROUP = { principalId: "group-1", principalType: "group" } as const;

let world: Awaited<ReturnType<typeof policyWorld>>;

beforeAll(async () => {
  world = await policyWorld();
});

afterEach(() => {
  mock.restore();
});

async function verifiedHistory(entries: readonly VectorEntry[]) {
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
  return {
    history: finished.value,
    nodes: new Map(appended.value.indexNodes.map((node) => [node.hash, node])),
  };
}

test("oversized projection current, mutation, and bundle history verify through Rust streaming", async () => {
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

  // Oversized external authority with a malformed projection member is deferred
  // until ExternalAuthority::read runs, and refused as invalid_shape.
  const [small] = await world.signed({ envelopes: [envelopeOf("user-admin")] });
  if (!small) throw new Error("missing small entry");
  const { history: smallHistory } = await verifiedHistory([small]);
  const { previousStates: __, ...smallCurrent } = bundleOf([small]);
  const issued = await verifyPrincipalPolicyCurrent({
    current: smallCurrent,
    history: smallHistory,
  });
  if (!issued.ok) throw issued.error;
  const head = authorityHead(2);
  const badLargeAuthority = {
    currentHead: head,
    states: [
      {
        head,
        projection: [
          ...Array.from({ length: 4_500 }, (_, index) =>
            member(`auth-${String(index).padStart(5, "0")}`),
          ),
          { userId: 42, role: "admin" },
        ],
      },
    ],
  };
  // Direct admin mutation succeeds without rejecting unused malformed authority.
  const directAdmin = await verifyPrincipalPolicyCurrentMutation({
    current: smallCurrent,
    policy: issued.value,
    signerUserId: "user-admin",
    externalAuthority: badLargeAuthority as never,
  });
  expect(directAdmin.ok).toBe(true);

  // Non-admin signer hits ExternalAuthority::read and gets invalid_shape.
  const externalAttempt = await verifyPrincipalPolicyCurrentMutation({
    current: smallCurrent,
    policy: issued.value,
    signerUserId: "user-outsider",
    externalAuthority: badLargeAuthority as never,
  });
  expectVerificationError(externalAttempt, "invalid_shape");
  expect(!externalAttempt.ok && externalAttempt.error.message).toBe(
    "principal policy external authority is invalid",
  );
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
