import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import type { KeyingVerificationResult } from "../core/verificationError";
import { verifyPrincipalPolicyBundle } from "./principalPolicy";
import {
  createBundle,
  createPolicySigner,
  policyMember,
  signPolicyState,
} from "./principalPolicyTestFixtures";
import type {
  PrincipalPolicyBundle,
  PrincipalPolicySignerPublicKey,
  PrincipalPolicySnapshot,
} from "./principalPolicyTypes";

type Signer = Awaited<ReturnType<typeof createPolicySigner>>;
type SignedState = Awaited<ReturnType<typeof signPolicyState>>;

/**
 * A chain of `length` states of a group whose admins are `signers`. The
 * state at version `v` is signed by `signerOf(v)`, and by the first admin
 * when no signer is named.
 */
export async function chainOf(
  length: number,
  signers?: readonly Signer[],
  signerOf?: (version: number) => Signer,
) {
  const signer = signers?.[0] ?? (await createPolicySigner());
  const admins = signers ?? [signer];
  const shared = {
    principalId: `group-port-${crypto.randomUUID()}`,
    principalKeyPair: generateKemSeedAndKeyPair(),
    members: admins.map(({ userId }) => ({ userId })),
    projection: admins.map((admin) => policyMember(admin, "admin")),
  };
  const states: SignedState[] = [];
  for (let version = 1; version <= length; version += 1) {
    states.push(
      await signPolicyState({
        ...shared,
        signer: signerOf?.(version) ?? signer,
        version,
        prevStateHash: states.at(-1)?.state.stateHash ?? null,
      }),
    );
  }
  const current = states.at(-1);
  if (!current) throw new Error("missing policy state");
  const bundle = createBundle({
    current,
    previous: states.slice(0, -1).map((state) => state.entry),
  });
  return { signer, admins, states, bundle };
}

export function snapshotOf(
  bundle: PrincipalPolicyBundle,
): PrincipalPolicySnapshot {
  return {
    currentState: bundle.currentState,
    currentProjection: bundle.currentProjection,
    currentGrants: bundle.currentGrants,
    previousStates: bundle.previousStates,
  };
}

/** What verifying `bundle` with its signers' keys answers. */
export function bundleAnswer(
  bundle: PrincipalPolicyBundle,
  signerPublicKeys: readonly PrincipalPolicySignerPublicKey[],
) {
  return answerOf(verifyPrincipalPolicyBundle({ bundle, signerPublicKeys }));
}

export async function answerOf<T>(
  result: Promise<KeyingVerificationResult<T>>,
) {
  const answer = await result;
  return answer.ok
    ? { ok: true }
    : { ok: false, code: answer.error.code, message: answer.error.message };
}
