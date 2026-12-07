import {
  KeyingErrorKind,
  PrincipalCollectionKind,
  PrincipalPolicyValidationCode,
} from "@tearleads/core";
import { keyingRefusalToError } from "../keying/core/coreRefusal";
import {
  normalizePrincipalCollection,
  type PrincipalCollection,
  principalCollectionRoot,
} from "./principalCollectionKeying";
import { PrincipalPolicyValidationError } from "./principalPolicyValidationError";
import type { PrincipalStateMemberEnvelope } from "./principalStateTypes";

export class PrincipalMemberEnvelopeValidationError extends PrincipalPolicyValidationError {
  constructor(message: string) {
    super("invalid_artifact", message);
    this.name = "PrincipalMemberEnvelopeValidationError";
  }
}

/**
 * Envelopes are ordered by user id alone: recipient identity is the user id
 * now that a principal cannot contain another principal. An envelope is about
 * 6.5 KiB of JSON, so 64 of them fit one keying request.
 */
const ENVELOPES: PrincipalCollection<PrincipalStateMemberEnvelope> = {
  kind: PrincipalCollectionKind.MEMBER_ENVELOPES,
  runLength: 64,
  pick: (envelope) => ({
    userId: envelope.userId,
    userDeviceStateHash: envelope.userDeviceStateHash,
    userKeyEpoch: envelope.userKeyEpoch,
    memberKeyFingerprint: envelope.memberKeyFingerprint,
    kemCipherText: envelope.kemCipherText,
    wrappedKey: envelope.wrappedKey,
  }),
  key: (envelope) => envelope.userId,
  refuseOversize: () => {
    throw new PrincipalMemberEnvelopeValidationError(
      "Principal member envelopes are larger than a keying request carries",
    );
  },
  // Every refusal of an envelope is this error, as it was in TypeScript.
  refused: (refusal) =>
    refusal?.kind === KeyingErrorKind.PRINCIPAL_POLICY_VALIDATION &&
    refusal.policyCode === PrincipalPolicyValidationCode.INVALID_ARTIFACT
      ? new PrincipalMemberEnvelopeValidationError(refusal.message)
      : keyingRefusalToError(refusal),
};

export function normalizePrincipalStateMemberEnvelopes(
  envelopes: ReadonlyArray<PrincipalStateMemberEnvelope>,
): PrincipalStateMemberEnvelope[] {
  return normalizePrincipalCollection(ENVELOPES, envelopes);
}

export async function computePrincipalMemberEnvelopesRoot(
  envelopes: ReadonlyArray<PrincipalStateMemberEnvelope>,
): Promise<string> {
  return principalCollectionRoot(ENVELOPES, envelopes);
}
