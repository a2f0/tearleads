import { db } from "@tearleads/api-shared/postgres";
import {
  type PrincipalProjectionMember,
  type PrincipalStateMemberEnvelope,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import invariant from "invariant";
import { loadCurrentUserDeviceHeads } from "../../../src/access/read/userDeviceHeads";

export async function createPrincipalMemberEnvelopes(input: {
  readonly principalSecretKey: Uint8Array;
  readonly projection: readonly Pick<PrincipalProjectionMember, "userId">[];
}): Promise<{
  memberEnvelopes: PrincipalStateMemberEnvelope[];
  stateMembers: Array<{ userId: string }>;
}> {
  const stateMembers = input.projection.map((member) => ({
    userId: member.userId,
  }));
  const currentHeads = await loadCurrentUserDeviceHeads(
    db,
    stateMembers.map((member) => member.userId),
  );
  const memberEnvelopes = await Promise.all(
    stateMembers.map(async (member) => {
      // Every member is a user, so there is no group-recipient branch.
      const recipient = currentHeads.get(member.userId);
      invariant(recipient, "expected user principal member recipient");
      const encapsulationPublicKey = base64ToBytes(
        recipient.userEncryptionPublicKey,
      );

      const [wrappedGroupKey] = await wrapDekForRecipients(
        input.principalSecretKey,
        [encapsulationPublicKey],
      );
      invariant(wrappedGroupKey, "expected principal member envelope");

      return {
        userId: member.userId,
        userDeviceStateHash: recipient.stateHash,
        userKeyEpoch: recipient.keyEpoch,
        memberKeyFingerprint: recipient.userEncryptionKeyFingerprint,
        kemCipherText: bytesToBase64(wrappedGroupKey.kemCipherText),
        wrappedKey: bytesToBase64(wrappedGroupKey.wrappedKey),
      };
    }),
  );

  return { memberEnvelopes, stateMembers };
}
