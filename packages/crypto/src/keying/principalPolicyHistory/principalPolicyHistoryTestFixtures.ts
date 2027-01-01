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
  chainEntry,
  GROUP,
  signerPublicKeyOf,
  type VectorEntry,
  type VectorSignerKey,
  withPolicySignaturesSaidTo,
} from "../principalPolicy/principalPolicyVectors.testFixtures";
import {
  createPrincipalPolicyHistoryVerifier,
  restorePrincipalPolicyHistoryVerifier,
} from "./principalPolicyHistory";
import type {
  PrincipalPolicyHistoryInput,
  PrincipalPolicyHistoryPage,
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

/** The history a verifier issues for `entries` of `GROUP`, which `admin` signed. */
export async function verifiedHistoryOf(
  entries: readonly VectorEntry[],
  admin: VectorSignerKey,
) {
  const verifier = createPrincipalPolicyHistoryVerifier(GROUP);
  const { value: appended } = await withPolicySignaturesSaidTo(true, () =>
    verifier.append({
      entries: entries.map(chainEntry),
      signerPublicKeys: [signerPublicKeyOf(admin)],
    }),
  );
  const { indexNodes } = accepted(appended);
  const last = entries.at(-1);
  if (!last) throw new Error("missing entry");
  const history = accepted(verifier.finish(historyHead(last.state)));
  return { history, indexNodes, last };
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

/** Expects `verifier` to accept `entries` as its next page. */
export async function expectPageAccepted(
  verifier: PrincipalPolicyHistoryVerifier,
  entries: PrincipalPolicyHistoryPage["entries"],
  signerPublicKeys: PrincipalPolicyHistoryPage["signerPublicKeys"],
  evidence: Pick<PrincipalPolicyHistoryPage, "externalAuthority"> = {},
): Promise<void> {
  const page = { entries, signerPublicKeys, ...evidence };
  expect((await verifier.append(page)).ok).toBe(true);
}

/** Expects `verifier` to refuse `entries` as its next page with `code`. */
export async function expectPageRefused(
  verifier: PrincipalPolicyHistoryVerifier,
  code: KeyingVerificationCode,
  entries: PrincipalPolicyHistoryPage["entries"],
  signerPublicKeys: PrincipalPolicyHistoryPage["signerPublicKeys"],
  evidence: Pick<PrincipalPolicyHistoryPage, "externalAuthority"> = {},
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
