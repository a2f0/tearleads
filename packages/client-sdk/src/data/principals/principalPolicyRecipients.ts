import { wrapDekForRecipients } from "@tearleads/crypto";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type {
  PrincipalMemberEnvelopeRequest,
  PrincipalProjectionMemberRequest,
} from "@tearleads/validators/request";
import type { PrincipalMemberEnvelopeResponse } from "@tearleads/validators/response";
import { assertPrincipalIdentityCommitments } from "../principalContracts/principalIdentityCommitments";
import type {
  TrustedUserIdentity,
  UserEncryptionKeyTarget,
} from "../trustedUserIdentity";

function toPrincipalMemberEnvelopeRequest(input: {
  readonly envelope: {
    readonly keyFingerprint: string;
    readonly kemCipherText: Uint8Array;
    readonly wrappedKey: Uint8Array;
  };
  readonly recipient: UserEncryptionKeyTarget;
}): PrincipalMemberEnvelopeRequest {
  return {
    userId: input.recipient.userId,
    userDeviceStateHash: input.recipient.userDeviceStateHash,
    userKeyEpoch: input.recipient.userKeyEpoch,
    memberKeyFingerprint: input.envelope.keyFingerprint,
    kemCipherText: bytesToBase64(input.envelope.kemCipherText),
    wrappedKey: bytesToBase64(input.envelope.wrappedKey),
  };
}

export function toRecipientEntries(
  envelopes: ReadonlyArray<PrincipalMemberEnvelopeResponse>,
) {
  return envelopes.map((envelope) => ({
    keyFingerprint: envelope.memberKeyFingerprint,
    kemCipherText: base64ToBytes(envelope.kemCipherText),
    wrappedKey: base64ToBytes(envelope.wrappedKey),
  }));
}

/** Every projected member is a user, so there is no group recipient branch. */
function toRekeyRecipientEntries(input: {
  readonly projection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly userEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
}): UserEncryptionKeyTarget[] {
  const keysById = new Map(
    input.userEncryptionKeys.map((target) => [target.userId, target]),
  );

  return input.projection.map((member) => {
    const target = keysById.get(member.userId);
    if (!target) {
      throw new Error(`Missing user encryption key for user ${member.userId}`);
    }

    return target;
  });
}

export async function rewrapProjectionMemberEnvelopes(input: {
  readonly projection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly secretKey: Uint8Array;
  readonly userEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
  readonly users: ReadonlyArray<TrustedUserIdentity>;
}): Promise<PrincipalMemberEnvelopeRequest[]> {
  const users = new Map(input.users.map((user) => [user.userId, user]));
  await assertPrincipalIdentityCommitments({
    authenticated: false,
    projections: [input.projection],
    resolveTrustedUserIdentity: async (userId) => users.get(userId) ?? null,
  });
  const recipients = toRekeyRecipientEntries(input);
  if (recipients.length === 0) {
    return [];
  }
  const wrappedRecipients = await wrapDekForRecipients(
    input.secretKey,
    recipients.map((recipient) => recipient.publicKey),
  );

  return wrappedRecipients.map((envelope, index) => {
    const recipient = recipients[index];
    if (!recipient) {
      throw new Error("Missing recipient entry for wrapped member envelope");
    }
    return toPrincipalMemberEnvelopeRequest({
      envelope,
      recipient,
    });
  });
}
