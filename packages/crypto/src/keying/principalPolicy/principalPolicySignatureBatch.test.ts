import { afterEach, expect, mock, test } from "bun:test";
import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import { watchCoreVerification } from "../../signing/signatureBatch.testFixtures";
import { verifyPrincipalPolicyBundle } from "../index";
import {
  clearPrincipalPolicySignatureCaches,
  createBundle,
  createPolicySigner,
  signPolicyState,
} from "./principalPolicyTestFixtures";
import type { PrincipalPolicyBundle } from "./principalPolicyTypes";

afterEach(() => {
  mock.restore();
});

type SignedPolicyState = Awaited<ReturnType<typeof signPolicyState>>;

async function policyHistory(length: number) {
  const signer = await createPolicySigner();
  const shared = {
    principalId: `group-batch-${crypto.randomUUID()}`,
    principalKeyPair: generateKemSeedAndKeyPair(),
    members: [{ userId: signer.userId }],
    signer,
  };
  const states: SignedPolicyState[] = [];
  for (let version = 1; version <= length; version += 1) {
    states.push(
      await signPolicyState({
        ...shared,
        version,
        prevStateHash: states.at(-1)?.state.stateHash ?? null,
      }),
    );
  }
  const bundleThrough = (count: number): PrincipalPolicyBundle => {
    const current = states[count - 1];
    if (!current) throw new Error("missing policy state");
    return createBundle({
      current,
      previous: states.slice(0, count - 1).map((state) => state.entry),
    });
  };
  return { signer, states, bundleThrough };
}

/** `bundle` with the state at `position` carrying another state's signature. */
function withSignature(
  bundle: PrincipalPolicyBundle,
  position: number,
  signature: string,
): PrincipalPolicyBundle {
  if (position === bundle.previousStates.length) {
    return { ...bundle, currentState: { ...bundle.currentState, signature } };
  }
  return {
    ...bundle,
    previousStates: bundle.previousStates.map((entry, index) =>
      index === position
        ? { ...entry, state: { ...entry.state, signature } }
        : entry,
    ),
  };
}

async function outcome(
  bundle: PrincipalPolicyBundle,
  signer: Awaited<ReturnType<typeof createPolicySigner>>,
) {
  const result = await verifyPrincipalPolicyBundle({
    bundle,
    signerPublicKeys: [signer],
  });
  return result.ok
    ? { ok: true }
    : { ok: false, code: result.error.code, message: result.error.message };
}

const SIGNATURE_REFUSAL: Awaited<ReturnType<typeof outcome>> = {
  ok: false,
  code: "signature_mismatch",
  message: "principal policy state signature verification failed",
};

test("a policy history's signatures cross into the core together, and an extension only for what is new", async () => {
  const { signer, bundleThrough } = await policyHistory(6);
  clearPrincipalPolicySignatureCaches();
  const core = watchCoreVerification();
  expect(await outcome(bundleThrough(4), signer)).toEqual({ ok: true });
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [4] });
  expect(await outcome(bundleThrough(4), signer)).toEqual({ ok: true });
  expect(core.counts().batch).toBe(1);
  expect(await outcome(bundleThrough(6), signer)).toEqual({ ok: true });
  expect(core.counts()).toEqual({ single: 0, batch: 2, batched: [4, 2] });
});

test("a forged signature at any position refuses the history, cold or warm", async () => {
  const { signer, states, bundleThrough } = await policyHistory(5);
  const full = bundleThrough(5);
  for (const warm of [false, true]) {
    for (const position of states.keys()) {
      clearPrincipalPolicySignatureCaches();
      if (warm) expect(await outcome(full, signer)).toEqual({ ok: true });
      const borrowed = states[(position + 1) % states.length];
      if (!borrowed) throw new Error("missing policy state");
      const forged = withSignature(full, position, borrowed.state.signature);
      expect(await outcome(forged, signer)).toEqual(SIGNATURE_REFUSAL);
      expect(await outcome(forged, signer)).toEqual(SIGNATURE_REFUSAL);
      expect(await outcome(full, signer)).toEqual({ ok: true });
    }
  }
});

test("a structural refusal anywhere in the chain comes before any signature is verified", async () => {
  const { signer, states, bundleThrough } = await policyHistory(5);
  const full = bundleThrough(5);
  const first = states[0];
  if (!first) throw new Error("missing policy state");
  // A forged signature early in the chain, and a broken link after it.
  const forged = withSignature(full, 1, first.state.signature);
  const broken: PrincipalPolicyBundle = {
    ...forged,
    previousStates: forged.previousStates.map((entry, index) =>
      index === 3
        ? { ...entry, state: { ...entry.state, prevStateHash: null } }
        : entry,
    ),
  };
  clearPrincipalPolicySignatureCaches();
  const core = watchCoreVerification();
  const refusal = await outcome(broken, signer);
  expect(refusal.ok).toBe(false);
  expect(refusal.code).not.toBe("signature_mismatch");
  expect(core.counts()).toEqual({ single: 0, batch: 0, batched: [] });
});
