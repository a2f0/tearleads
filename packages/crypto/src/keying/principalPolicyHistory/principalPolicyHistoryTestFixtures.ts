import { expect } from "bun:test";
import { generateKemSeedAndKeyPair } from "../../encapsulation/generateKeyPair";
import type { KeyingVerificationCode } from "../core/verificationError";
import {
  accepted,
  createPolicySigner,
  expectVerificationError,
  signPolicyState,
} from "../principalPolicy/principalPolicyTestFixtures";
import type {
  PrincipalPolicySignedState,
  ReferencedPrincipalHead,
} from "../principalPolicy/principalPolicyTypes";
import {
  createPrincipalPolicyHistoryVerifier,
  restorePrincipalPolicyHistoryVerifier,
} from "./principalPolicyHistory";
import type {
  PrincipalPolicyHistoryInput,
  PrincipalPolicyHistoryVerifier,
} from "./principalPolicyHistoryTypes";

export function historyHead(
  state: PrincipalPolicySignedState,
): ReferencedPrincipalHead {
  return {
    principalId: state.principalId,
    principalType: state.principalType,
    version: state.version,
    stateHash: state.stateHash,
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
  };
}

export async function historyFixture() {
  const signer = await createPolicySigner();
  const shared = {
    principalId: "paged-group",
    principalKeyPair: generateKemSeedAndKeyPair(),
    members: [{ userId: signer.userId }],
    signer,
  };
  const sign = (version: number, prevStateHash: string | null) =>
    signPolicyState({ ...shared, version, prevStateHash });
  const first = await sign(1, null);
  const second = await sign(2, first.state.stateHash);
  const third = await sign(3, second.state.stateHash);
  const scope = {
    principalId: shared.principalId,
    principalType: "group" as const,
  };
  const create = () => createPrincipalPolicyHistoryVerifier(scope);
  return { shared, scope, signer, first, second, third, create };
}

/** A signed state and its artifacts, as a policy bundle's current entry. */
export function currentArtifacts(
  signed: Awaited<ReturnType<typeof signPolicyState>>,
) {
  return {
    currentState: signed.state,
    currentProjection: signed.entry.projection,
    currentGrants: signed.entry.grants,
    currentPayload: signed.payload,
    currentMemberEnvelopes: {
      principalType: signed.state.principalType,
      principalId: signed.state.principalId,
      stateHash: signed.state.stateHash,
      epoch: signed.state.keyEpoch,
      envelopes: signed.memberEnvelopes,
    },
  };
}

type HistoryPage = Parameters<PrincipalPolicyHistoryVerifier["append"]>[0];

/** Expects `verifier` to accept `entries` as its next page. */
export async function expectPageAccepted(
  verifier: PrincipalPolicyHistoryVerifier,
  entries: HistoryPage["entries"],
  signerPublicKeys: HistoryPage["signerPublicKeys"],
  evidence: Pick<HistoryPage, "externalAuthority"> = {},
): Promise<void> {
  const page = { entries, signerPublicKeys, ...evidence };
  expect((await verifier.append(page)).ok).toBe(true);
}

/** Expects `verifier` to refuse `entries` as its next page with `code`. */
export async function expectPageRefused(
  verifier: PrincipalPolicyHistoryVerifier,
  code: KeyingVerificationCode,
  entries: HistoryPage["entries"],
  signerPublicKeys: HistoryPage["signerPublicKeys"],
  evidence: Pick<HistoryPage, "externalAuthority"> = {},
): Promise<void> {
  const page = { entries, signerPublicKeys, ...evidence };
  expectVerificationError(await verifier.append(page), code);
}

/** A fresh local key that seals saved progress for `context`. */
export function progressProtection(context: string) {
  return { localKey: crypto.getRandomValues(new Uint8Array(32)), context };
}

export async function roundTripHistoryVerifier(
  verifier: PrincipalPolicyHistoryVerifier,
  input: PrincipalPolicyHistoryInput,
): Promise<PrincipalPolicyHistoryVerifier> {
  const protection = progressProtection("history-test-restart");
  return accepted(
    await restorePrincipalPolicyHistoryVerifier(
      input,
      accepted(await verifier.exportProgress(protection)),
      protection,
    ),
  );
}
