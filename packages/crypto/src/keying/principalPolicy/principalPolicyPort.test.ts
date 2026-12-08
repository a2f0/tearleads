import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { watchCoreVerification } from "../../signing/signatureBatch.testFixtures";
import { principalKeyingClient } from "../core/principalKeyingClient";
import {
  verifyPrincipalPolicyBundle,
  verifyPrincipalPolicySnapshot,
} from "./principalPolicy";
import { normalizePrincipalPolicyStateChainEntry } from "./principalPolicyChainEntry";
import {
  answerOf,
  chainOf,
  snapshotOf,
} from "./principalPolicyPort.testFixtures";
import {
  clearPrincipalPolicySignatureCaches,
  createBundle,
  createPolicySigner,
  policyMember,
  signPolicyState,
} from "./principalPolicyTestFixtures";

/*
 * What the principal policy adapters do that the recorded vectors cannot
 * show: how often they cross into the core, what they build a verified
 * policy from, what they make of an answer the core must never give, and how
 * a policy too long for one keying request is still verified.
 */

afterEach(() => {
  mock.restore();
});

/** What a chain was read with before one crossing read all of it. */
const PIECEMEAL = [
  "normalizePrincipalPolicyChainEntry",
  "normalizePrincipalState",
  "principalStateHash",
  "normalizePrincipalCollection",
  "principalCollectionRoot",
] as const;

test("a chain crosses into the core once, and a verified policy holds the caller's states", async () => {
  const { signer, bundle } = await chainOf(3);
  const whole = spyOn(principalKeyingClient, "verifyPrincipalPolicyChain");
  const piecemeal = PIECEMEAL.map((method) =>
    spyOn(principalKeyingClient, method),
  );
  const verifications = watchCoreVerification();
  clearPrincipalPolicySignatureCaches();
  const result = await verifyPrincipalPolicyBundle({
    bundle,
    signerPublicKeys: [signer],
  });
  if (!result.ok) throw result.error;
  // One crossing reads the chain, and one checks its three signatures.
  expect(whole).toHaveBeenCalledTimes(1);
  for (const method of piecemeal) {
    expect(method).not.toHaveBeenCalled();
  }
  expect(verifications.counts()).toEqual({ single: 0, batch: 1, batched: [3] });

  const policy = result.value;
  expect(policy.state).toBe(bundle.currentState);
  expect(policy.history?.map((entry) => entry.state)).toEqual([
    ...bundle.previousStates.map((entry) => entry.state),
    bundle.currentState,
  ]);
  expect(policy.history?.[0]?.state).toBe(bundle.previousStates[0]?.state);
  expect(policy.projection).toBe(policy.history?.at(-1)?.projection ?? []);
  expect(policy.projection).not.toBe(bundle.currentProjection);
  expect(policy.projection).toEqual([policyMember(signer, "admin")]);
  expect(policy.checkpoint).toEqual({
    principalType: "group",
    principalId: bundle.currentState.principalId,
    version: 3,
    stateHash: bundle.currentState.stateHash,
  });
});

test("a signer with no key refuses a chain before any signature is verified", async () => {
  const first = await createPolicySigner("user-first");
  const second = await createPolicySigner("user-second");
  // The third state is the first one the second admin signs.
  const { bundle } = await chainOf(4, [first, second], (version) =>
    version < 3 ? first : second,
  );
  clearPrincipalPolicySignatureCaches();
  const verifications = watchCoreVerification();
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({ bundle, signerPublicKeys: [first] }),
    ),
  ).toEqual({
    ok: false,
    code: "missing_dependency",
    message: "principal policy signer public key is unavailable",
  });
  expect(verifications.counts()).toEqual({ single: 0, batch: 0, batched: [] });
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle,
        signerPublicKeys: [first, second],
      }),
    ),
  ).toEqual({ ok: true });
});

test("an answer that accepts a chain without its signatures is a fault, never a policy", async () => {
  const { signer, bundle } = await chainOf(2);
  const stranger = await createPolicySigner("user-stranger");
  const honest = principalKeyingClient.verifyPrincipalPolicyChain.bind(
    principalKeyingClient,
  );
  const fault = {
    ok: false,
    code: "invalid_shape" as const,
    message:
      "@tearleads/core accepted a principal policy chain without its signatures",
  };
  const answered = spyOn(principalKeyingClient, "verifyPrincipalPolicyChain");
  const verify = () =>
    answerOf(
      verifyPrincipalPolicyBundle({ bundle, signerPublicKeys: [signer] }),
    );

  // No signature at all.
  answered.mockImplementation((request) => ({
    ...honest(request),
    obligations: [],
  }));
  expect(await verify()).toEqual(fault);
  // A signature for one state of two.
  answered.mockImplementation((request) => {
    const answer = honest(request);
    return { ...answer, obligations: answer.obligations.slice(0, 1) };
  });
  expect(await verify()).toEqual(fault);
  // A signature under a key the caller did not give.
  answered.mockImplementation((request) => {
    const answer = honest(request);
    return {
      ...answer,
      obligations: answer.obligations.map((obligation) => ({
        ...obligation,
        publicKey: stranger.signingPublicKey,
      })),
    };
  });
  expect(await verify()).toEqual(fault);
  // An order for one entry of two.
  answered.mockImplementation((request) => {
    const answer = honest(request);
    if (answer.outcome.case !== "value") throw new Error("not accepted");
    return {
      ...answer,
      outcome: {
        case: "value",
        value: {
          ...answer.outcome.value,
          entries: answer.outcome.value.entries.slice(0, 1),
        },
      },
    };
  });
  expect(await verify()).toEqual({
    ...fault,
    message:
      "@tearleads/core answered for a principal policy chain it was not given",
  });
  // An order that names a member twice.
  answered.mockImplementation((request) => {
    const answer = honest(request);
    if (answer.outcome.case !== "value") throw new Error("not accepted");
    return {
      ...answer,
      outcome: {
        case: "value",
        value: {
          ...answer.outcome.value,
          entries: answer.outcome.value.entries.map((order) => ({
            ...order,
            projection: [0, 0],
          })),
        },
      },
    };
  });
  expect(await verify()).toEqual({
    ...fault,
    message: "@tearleads/core ordered a principal collection it was not given",
  });
  answered.mockRestore();
  expect(await verify()).toEqual({ ok: true });
});

test("a signer's key that is no bytes, and a payload that is no text, are refused", async () => {
  const { signer, bundle } = await chainOf(1);
  const noKey: unknown = { ...signer, signingPublicKey: "key" };
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle,
        signerPublicKeys: [noKey as never],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "principal policy signer public key missing",
  });
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle: { ...bundle, currentPayload: { ciphertext: 7 as never } },
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "principal policy payload ciphertext must be a string",
  });
});

/** A group of `count` members, too long for one keying request. */
async function largeGroup(count: number) {
  const signer = await createPolicySigner();
  const fingerprint = signer.identityBundleFingerprint;
  const projection = [
    policyMember(signer, "admin"),
    ...Array.from({ length: count }, (_, index) =>
      policyMember({
        userId: `user-${String(index).padStart(6, "0")}`,
        identityBundleFingerprint: fingerprint,
      }),
    ),
  ];
  const first = await signPolicyState({
    principalId: "group-large",
    signer,
    version: 1,
    prevStateHash: null,
    members: projection.map(({ userId }) => ({ userId })),
    projection,
    memberEnvelopes: [],
  });
  return { signer, first, projection };
}

test("a chain too long for one keying request is verified in core via streaming", async () => {
  const { signer, first, projection } = await largeGroup(4000);
  const snapshot = snapshotOf(createBundle({ current: first }));
  expect(JSON.stringify(snapshot).length).toBeGreaterThan(512 * 1024);
  const whole = spyOn(principalKeyingClient, "verifyPrincipalPolicyChain");
  const page = spyOn(principalKeyingClient, "verifyPrincipalPolicyHistoryPage");
  const stepped = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  clearPrincipalPolicySignatureCaches();
  const result = await verifyPrincipalPolicySnapshot({
    snapshot,
    signerPublicKeys: [signer],
  });
  if (!result.ok) throw result.error;
  expect(whole).not.toHaveBeenCalled();
  expect(page).toHaveBeenCalledTimes(1);
  expect(stepped.mock.calls.length).toBeGreaterThan(1);
  expect(result.value.projection).toHaveLength(projection.length);
  expect(result.value.state).toBe(snapshot.currentState);

  // The refusals of the long path are the ones the short path gives.
  const demoted = {
    ...snapshot,
    currentProjection: projection.map((member) => ({
      ...member,
      role: "member" as const,
    })),
  };
  expect(
    await answerOf(
      verifyPrincipalPolicySnapshot({
        snapshot: demoted,
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "hash_mismatch",
    message: "principal policy projection root does not match projection",
  });
});

test("a bundle whose payload is too long for one keying request is verified in core", async () => {
  const signer = await createPolicySigner();
  const { bundle } = await chainOf(1, [signer]);
  const whole = spyOn(principalKeyingClient, "verifyPrincipalPolicyChain");
  const current = spyOn(principalKeyingClient, "verifyPrincipalPolicyCurrent");
  const stepped = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  const long = { ciphertext: "p".repeat(600 * 1024) };
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle: { ...bundle, currentPayload: long },
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "hash_mismatch",
    message: "principal policy payload hash does not match current state",
  });
  expect(whole).not.toHaveBeenCalled();
  expect(current).toHaveBeenCalledTimes(1);
  expect(stepped.mock.calls.length).toBeGreaterThan(1);
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({ bundle, signerPublicKeys: [signer] }),
    ),
  ).toEqual({ ok: true });
  expect(whole).toHaveBeenCalledTimes(1);
});

test("a state too long to cross alone is refused inside a chain as it is alone", async () => {
  const { signer, bundle } = await chainOf(2);
  const long = { ...bundle.currentState, signerDeviceId: "d".repeat(70_000) };
  const whole = spyOn(principalKeyingClient, "verifyPrincipalPolicyChain");
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle: { ...bundle, currentState: long },
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "principal state is larger than a keying request carries",
  });
  expect(whole).not.toHaveBeenCalled();
  // A state with a long field its signature does not cover crosses.
  const noted = { ...bundle.currentState, note: "n".repeat(70_000) };
  expect(
    await answerOf(
      verifyPrincipalPolicyBundle({
        bundle: { ...bundle, currentState: noted },
        signerPublicKeys: [signer],
      }),
    ),
  ).toEqual({ ok: true });
  expect(whole).toHaveBeenCalledTimes(1);
});

test("a chain entry is normalized in one crossing, and a long one in streamed steps", async () => {
  const { states } = await chainOf(1);
  const short = states[0]?.entry;
  if (!short) throw new Error("missing policy state");
  const whole = spyOn(
    principalKeyingClient,
    "normalizePrincipalPolicyChainEntry",
  );
  const steps = spyOn(principalKeyingClient, "stepPrincipalPolicy");
  const normalized = await normalizePrincipalPolicyStateChainEntry(short);
  expect(whole).toHaveBeenCalledTimes(1);
  expect(steps).not.toHaveBeenCalled();
  expect(normalized.state).toBe(short.state);
  expect(normalized.projection).toEqual([...short.projection]);
  expect(normalized.projection).not.toBe(short.projection);

  const { first, projection } = await largeGroup(4000);
  const reversed = { ...first.entry, projection: [...projection].reverse() };
  const long = await normalizePrincipalPolicyStateChainEntry(reversed);
  expect(whole).toHaveBeenCalledTimes(2);
  expect(steps.mock.calls.length).toBeGreaterThan(1);
  expect(long.projection.map(({ userId }) => userId)).toEqual(
    projection.map(({ userId }) => userId).sort(),
  );
});
