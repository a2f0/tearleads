import { afterEach, beforeAll, expect, mock, spyOn, test } from "bun:test";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { createPrincipalPolicyHistoryVerifier } from "../principalPolicyHistory/principalPolicyHistory";
import { historyHead } from "../principalPolicyHistory/principalPolicyHistoryTestFixtures";
import {
  verifyPrincipalPolicyBundle,
  verifyPrincipalPolicySnapshot,
} from "./principalPolicy";
import { answerOf, chainOf } from "./principalPolicyPort.testFixtures";
import {
  createPolicySigner,
  expectVerificationError,
} from "./principalPolicyTestFixtures";
import { policyWorld } from "./principalPolicyVectorCases.testFixtures";
import {
  bundleOf,
  chainEntry,
  member,
  publicKeyOf,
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

test("oversized history page and snapshot enforce shrink, demotion, identity, and grant-removal transitions in Rust", async () => {
  const baseMembers = Array.from({ length: 4_500 }, (_, index) =>
    member(`member-${String(index).padStart(5, "0")}`),
  );
  const fullProjection = [
    member("user-admin", "admin", "11"),
    member("user-co-admin", "admin", "11"),
    ...baseMembers,
  ];
  const signerPublicKeys = [
    {
      userId: world.admin.userId,
      signingKeyFingerprint: world.admin.signingKeyFingerprint,
      signingPublicKey: publicKeyOf(world.admin),
    },
  ];
  const stepped = spyOn(principalKeyingClient, "stepPrincipalPolicy");

  // 1. Additive change (4,502 -> 4,503 members) at same epoch succeeds in core.
  const added = await world.signed(
    { projection: fullProjection },
    { projection: [...fullProjection, member("zzz-new-member")] },
  );
  const addVerifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: addResult } = await withPolicySignaturesSaidTo(true, () =>
    addVerifier.append({ entries: added.map(chainEntry), signerPublicKeys }),
  );
  if (!addResult.ok) throw addResult.error;
  expect(addResult.value.throughVersion).toBe(2);
  expect(stepped.mock.calls.length).toBeGreaterThan(2);

  // 2. Shrink (drop 1 of 4,502 members) without key rotation -> key_epoch_reuse.
  const shrunk = await world.signed(
    { projection: fullProjection },
    { projection: fullProjection.slice(0, -1) },
  );
  const shrinkVerifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: shrinkResult } = await withPolicySignaturesSaidTo(true, () =>
    shrinkVerifier.append({
      entries: shrunk.map(chainEntry),
      signerPublicKeys,
    }),
  );
  expectVerificationError(shrinkResult, "key_epoch_reuse");

  // 3. Role demotion (admin -> member) without key rotation -> key_epoch_reuse.
  const demoted = await world.signed(
    { projection: fullProjection },
    {
      projection: [
        member("user-admin", "admin", "11"),
        member("user-co-admin", "member", "11"),
        ...baseMembers,
      ],
    },
  );
  const demoteVerifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: demoteResult } = await withPolicySignaturesSaidTo(true, () =>
    demoteVerifier.append({
      entries: demoted.map(chainEntry),
      signerPublicKeys,
    }),
  );
  expectVerificationError(demoteResult, "key_epoch_reuse");

  // 4. Continuing member identity change even WITH key rotation -> hash_mismatch.
  const identityChanged = await world.signed(
    { projection: fullProjection },
    {
      keyEpoch: 2,
      keyFill: 2,
      projection: [
        member("user-admin", "admin", "11"),
        member("user-co-admin", "admin", "22"),
        ...baseMembers,
      ],
    },
  );
  const idVerifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: idResult } = await withPolicySignaturesSaidTo(true, () =>
    idVerifier.append({
      entries: identityChanged.map(chainEntry),
      signerPublicKeys,
    }),
  );
  expectVerificationError(idResult, "hash_mismatch");

  // 5. Oversized snapshot enforces the exact same shrink refusal in Rust.
  const { previousStates, currentState, currentProjection, currentGrants } =
    bundleOf(shrunk);
  const { value: snapResult } = await withPolicySignaturesSaidTo(true, () =>
    verifyPrincipalPolicySnapshot({
      snapshot: {
        previousStates,
        currentState,
        currentProjection,
        currentGrants,
      },
      signerPublicKeys,
    }),
  );
  expectVerificationError(snapResult, "key_epoch_reuse");
});

test("oversized grant lists enforce grant removal without key rotation in Rust", async () => {
  const manyGrants = Array.from({ length: 10_000 }, (_, index) => ({
    containerId: `container-${String(index).padStart(6, "0")}`,
    accessLevel: "read" as const,
  }));
  expect(JSON.stringify(manyGrants).length).toBeGreaterThan(512 * 1024);
  const signerPublicKeys = [
    {
      userId: world.admin.userId,
      signingKeyFingerprint: world.admin.signingKeyFingerprint,
      signingPublicKey: publicKeyOf(world.admin),
    },
  ];
  const droppedSameEpoch = await world.signed(
    { grants: manyGrants },
    { grants: manyGrants.slice(0, -1) },
  );
  const v1 = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: r1 } = await withPolicySignaturesSaidTo(true, () =>
    v1.append({ entries: droppedSameEpoch.map(chainEntry), signerPublicKeys }),
  );
  expectVerificationError(r1, "key_epoch_reuse");

  const droppedRotated = await world.signed(
    { grants: manyGrants },
    { keyEpoch: 2, keyFill: 2, grants: manyGrants.slice(0, -1) },
  );
  const v2 = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: r2 } = await withPolicySignaturesSaidTo(true, () =>
    v2.append({ entries: droppedRotated.map(chainEntry), signerPublicKeys }),
  );
  if (!r2.ok) throw r2.error;
  expect(r2.value.throughVersion).toBe(2);
});

test("oversized multi-entry bundles enforce reference, checkpoint, missing-entry, and detached signer keys in Rust", async () => {
  const { signer, bundle, states } = await chainOf(59);
  expect(JSON.stringify(bundle).length).toBeGreaterThan(512 * 1024);
  const first = states[0]?.entry.state;
  if (!first) throw new Error("missing first state");

  // Matching reference and checkpoint pass.
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle,
        signerPublicKeys: [signer],
        expectedReference: historyHead(first),
        localCheckpoint: {
          principalType: first.principalType,
          principalId: first.principalId,
          version: first.version,
          stateHash: first.stateHash,
        },
      }),
    ),
  ).toEqual({ ok: true });

  // Conflicting checkpoint refuses with stale_predecessor after signatures.
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle,
        signerPublicKeys: [signer],
        localCheckpoint: {
          principalType: first.principalType,
          principalId: first.principalId,
          version: first.version,
          stateHash: "00".repeat(32),
        },
      }),
    ),
  ).toEqual({
    ok: false,
    code: "stale_predecessor",
    message: "principal policy chain does not extend the local checkpoint",
  });

  // Missing entry in previousStates refuses with missing_dependency.
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle: {
          ...bundle,
          previousStates: bundle.previousStates.map((entry, idx) =>
            idx === 10 ? (null as never) : entry,
          ),
        },
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "missing_dependency",
    message: "principal policy chain entry is missing",
  });

  // Signer-key list exceeding 512 KiB (>200 ML-DSA-87 public keys) streams via detachedSignerKeys.
  const extraSigners = await Promise.all(
    Array.from({ length: 205 }, (_, idx) =>
      createPolicySigner(`extra-signer-${idx}`),
    ),
  );
  const stepped = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  const { currentState, currentProjection, currentGrants } = bundle;
  const manyKeysSnapshot = {
    previousStates: [],
    currentState: states[0]?.entry.state ?? currentState,
    currentProjection: states[0]?.entry.projection ?? currentProjection,
    currentGrants: states[0]?.entry.grants ?? currentGrants,
  };
  expect(
    await answerOf(
      verifyPrincipalPolicySnapshot({
        snapshot: manyKeysSnapshot,
        signerPublicKeys: [...extraSigners, signer],
      }),
    ),
  ).toEqual({ ok: true });
  expect(stepped.mock.calls.length).toBeGreaterThan(1);
});
