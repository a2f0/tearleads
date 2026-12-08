import { runVerifier } from "../core/shared";
import type { KeyingVerificationResult } from "../core/verificationError";
import type { PrincipalPolicyExternalAuthority } from "../principalPolicy/principalPolicyExternalAuthorityTypes";
import type {
  PrincipalPolicyCurrent,
  VerifiedPrincipalPolicyCurrent,
} from "../principalPolicy/principalPolicyTypes";
import { verifyCurrentInCore } from "./principalPolicyCurrentCrossing";
import {
  issueVerifiedPrincipalPolicyCurrent,
  ownVerifiedPrincipalPolicyCurrent,
} from "./principalPolicyCurrentEvidence";
import { verifyOversizedCurrent } from "./principalPolicyCurrentOversized";

/** Bind a group's current artifacts and next signer to privately issued evidence. */
export function verifyPrincipalPolicyCurrentMutation(input: {
  readonly current: PrincipalPolicyCurrent;
  readonly policy: VerifiedPrincipalPolicyCurrent;
  readonly signerUserId: string;
  readonly externalAuthority?: PrincipalPolicyExternalAuthority | undefined;
}): Promise<KeyingVerificationResult<VerifiedPrincipalPolicyCurrent>> {
  return runVerifier(async () => {
    const prior = ownVerifiedPrincipalPolicyCurrent(input.policy);
    const current = structuredClone(input.current);
    const externalAuthority = structuredClone(input.externalAuthority);
    const signerUserId = input.signerUserId;
    const toVerify = {
      current,
      expected: prior.policy.state,
      mutation: {
        signerUserId,
        externalAuthority,
        latestAuthority: prior.latestAuthority,
      },
    };
    if (!verifyCurrentInCore(toVerify)) await verifyOversizedCurrent(toVerify);
    return issueVerifiedPrincipalPolicyCurrent(
      prior.policy,
      prior.latestAuthority,
    );
  });
}
