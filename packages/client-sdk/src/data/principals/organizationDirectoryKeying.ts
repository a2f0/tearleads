import {
  generateKemSeedAndKeyPair,
  normalizePrincipalProjectionMembers,
  toFingerprint,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  PrincipalMemberEnvelopeRequest,
  PrincipalProjectionMemberRequest,
} from "@tearleads/validators/request";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { assertPrincipalIdentityCommitments } from "../principalContracts/principalIdentityCommitments";
import {
  type UnwrapSecretKey,
  unwrapDekWithSecretKeys,
} from "../shared/unwrapSecretKeys";
import type {
  TrustedUserIdentity,
  UserEncryptionKeyTarget,
} from "../trustedUserIdentity";
import { principalSecretKeyMatchesState } from "./principalKeyValidation";
import {
  rewrapProjectionMemberEnvelopes,
  toRecipientEntries,
} from "./principalPolicyRecipients";

/** The predecessor fields the keep-or-rotate decision reads. */
export interface OrganizationDirectoryCurrentPolicy {
  readonly currentMemberEnvelopes: {
    readonly envelopes: readonly PrincipalMemberEnvelopeRequest[];
  };
  readonly currentProjection: readonly PrincipalProjectionMemberRequest[];
  readonly currentState: Pick<
    PrincipalPolicyBundleResponse["currentState"],
    "encapsulationPublicKey" | "keyEpoch" | "keyFingerprint"
  >;
}

/** The key material a directory successor signs. */
export interface OrganizationDirectoryKeying {
  readonly encapsulationPublicKey: string;
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly memberEnvelopes: PrincipalMemberEnvelopeRequest[];
}

function projectionMemberKey(member: PrincipalProjectionMemberRequest): string {
  return `${member.userId}\0${member.role}\0${member.identityBundleFingerprint}`;
}

function keptKeying(
  currentPolicy: OrganizationDirectoryCurrentPolicy,
  memberEnvelopes: PrincipalMemberEnvelopeRequest[],
): OrganizationDirectoryKeying {
  const { currentState } = currentPolicy;
  return {
    encapsulationPublicKey: currentState.encapsulationPublicKey,
    keyEpoch: currentState.keyEpoch,
    keyFingerprint: currentState.keyFingerprint,
    memberEnvelopes,
  };
}

/**
 * The organization secret the signer's own envelope opens, when it matches
 * the signed key. Null sends the successor through a rotation, which needs
 * no held secret and repairs any envelope that does not open to it.
 */
async function heldOrganizationSecret(input: {
  readonly currentPolicy: OrganizationDirectoryCurrentPolicy;
  readonly currentUserSecretKey: UnwrapSecretKey | null;
  readonly signerUserId: string;
}): Promise<Uint8Array | null> {
  if (!input.currentUserSecretKey) return null;
  // Only the signer's own envelope: one decapsulation.
  const own = input.currentPolicy.currentMemberEnvelopes.envelopes.filter(
    (envelope) => envelope.userId === input.signerUserId,
  );
  if (own.length !== 1) return null;
  let secret: Uint8Array;
  try {
    secret = await unwrapDekWithSecretKeys(
      toRecipientEntries(own),
      input.currentUserSecretKey,
    );
  } catch {
    return null;
  }
  return (await principalSecretKeyMatchesState(
    secret,
    input.currentPolicy.currentState,
  ))
    ? secret
    : null;
}

/**
 * A kept key re-wraps nobody, or only the added admins, so the checks a full
 * re-wrap runs across the projection run here before any request is built:
 * every member's identity commitment against the resolved identities, and no
 * added admin sharing an encapsulation key with a retained envelope.
 */
async function assertKeptRecipients(
  input: {
    readonly projection: ReadonlyArray<PrincipalProjectionMemberRequest>;
    readonly userEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
    readonly users: ReadonlyArray<TrustedUserIdentity>;
  },
  retained: readonly PrincipalMemberEnvelopeRequest[],
): Promise<void> {
  const users = new Map(input.users.map((user) => [user.userId, user]));
  const encryptionKeys = new Map(
    input.userEncryptionKeys.map((target) => [target.userId, target]),
  );
  await assertPrincipalIdentityCommitments({
    authenticated: false,
    projections: [input.projection],
    resolveTrustedUserIdentity: async (userId) => users.get(userId) ?? null,
  });
  const fingerprints = new Set(
    retained.map((envelope) => envelope.memberKeyFingerprint),
  );
  const retainedUsers = new Set(retained.map((envelope) => envelope.userId));
  for (const member of input.projection) {
    if (retainedUsers.has(member.userId)) continue;
    const target = encryptionKeys.get(member.userId);
    if (!target || fingerprints.has(target.keyFingerprint))
      throw new Error(
        "Organization directory recipients must not share an encapsulation key",
      );
  }
}

/**
 * A fresh key wrapped for every admin of the successor. A removed admin that
 * holds a retained admin's KEM secret still opens that admin's envelope: no
 * directory key can exclude it, and refusing the removal would let a
 * directory an honest server serves block it, so that case belongs to the
 * retained admin's own identity key rotation.
 */
async function rotatedKeying(input: {
  readonly currentPolicy: OrganizationDirectoryCurrentPolicy;
  readonly projection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly userEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
  readonly users: ReadonlyArray<TrustedUserIdentity>;
}): Promise<OrganizationDirectoryKeying> {
  const organizationKem = generateKemSeedAndKeyPair();
  return {
    encapsulationPublicKey: bytesToBase64(organizationKem.publicKey),
    keyEpoch: input.currentPolicy.currentState.keyEpoch + 1,
    keyFingerprint: await toFingerprint(organizationKem.publicKey),
    memberEnvelopes: await rewrapProjectionMemberEnvelopes({
      projection: input.projection,
      secretKey: organizationKem.secretKey,
      userEncryptionKeys: input.userEncryptionKeys,
      users: input.users,
    }),
  };
}

/**
 * Key material for the next organization directory state. An unchanged admin
 * projection keeps the key, epoch and envelopes; a projection that only adds
 * admins keeps the key and epoch and wraps the held secret for the added
 * admins alone. Any removal, changed member, or rotated admin user-key epoch
 * rotates to a fresh key wrapped for every admin.
 */
export async function organizationDirectoryKeying(input: {
  readonly currentPolicy: OrganizationDirectoryCurrentPolicy;
  readonly currentUserSecretKey: UnwrapSecretKey | null;
  /** The signing admin; only its envelope is opened to check the key. */
  readonly signerUserId: string;
  readonly projection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly userEncryptionKeys: ReadonlyArray<UserEncryptionKeyTarget>;
  readonly users: ReadonlyArray<TrustedUserIdentity>;
}): Promise<OrganizationDirectoryKeying> {
  const previous = new Set(
    normalizePrincipalProjectionMembers(
      input.currentPolicy.currentProjection,
    ).map(projectionMemberKey),
  );
  const added = input.projection.filter(
    (member) => !previous.has(projectionMemberKey(member)),
  );
  const keepsEveryMember =
    input.projection.length - added.length === previous.size;
  if (!keepsEveryMember) return rotatedKeying(input);
  // The predecessor's signed envelopes, re-served with only their signed
  // fields: a response may carry fields the request must not forward.
  const currentEnvelopes =
    input.currentPolicy.currentMemberEnvelopes.envelopes.map(
      (envelope): PrincipalMemberEnvelopeRequest => ({
        kemCipherText: envelope.kemCipherText,
        memberKeyFingerprint: envelope.memberKeyFingerprint,
        userDeviceStateHash: envelope.userDeviceStateHash,
        userId: envelope.userId,
        userKeyEpoch: envelope.userKeyEpoch,
        wrappedKey: envelope.wrappedKey,
      }),
    );
  // Rotate if any retained admin's device chain has moved to a newer user key
  // epoch so removed devices lose access to the directory key too.
  const encryptionKeysByUserId = new Map(
    input.userEncryptionKeys.map((target) => [target.userId, target]),
  );
  const hasStaleAdminUserEpoch = currentEnvelopes.some((envelope) => {
    const target = encryptionKeysByUserId.get(envelope.userId);
    return (
      !target ||
      target.userKeyEpoch !== envelope.userKeyEpoch ||
      target.keyFingerprint !== envelope.memberKeyFingerprint
    );
  });
  if (hasStaleAdminUserEpoch) return rotatedKeying(input);
  // Envelopes that share an encapsulation key are never re-served: rotating
  // re-wraps for every admin, which refuses a shared key as it always has.
  if (
    new Set(currentEnvelopes.map((envelope) => envelope.memberKeyFingerprint))
      .size !== currentEnvelopes.length
  )
    return rotatedKeying(input);
  const secret = await heldOrganizationSecret(input);
  if (!secret) return rotatedKeying(input);
  await assertKeptRecipients(input, currentEnvelopes);
  if (added.length === 0)
    return keptKeying(input.currentPolicy, currentEnvelopes);
  return keptKeying(input.currentPolicy, [
    ...currentEnvelopes,
    ...(await rewrapProjectionMemberEnvelopes({
      projection: added,
      secretKey: secret,
      userEncryptionKeys: input.userEncryptionKeys,
      users: input.users,
    })),
  ]);
}
