import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  computeUserIdentityBundleFingerprint,
  type PrincipalProjectionMember,
  type PrincipalStateMemberEnvelope,
  throwPrincipalPolicyValidationError,
  toFingerprint,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { listRegisteredUserIdentityKeys } from "../../access/read/principalIdentityBundles";
import {
  type CurrentUserDeviceHead,
  loadCurrentUserDeviceHeads,
  loadUserDeviceStatesByHash,
  type StoredUserDeviceStateRef,
  userDeviceStateRefKey,
} from "../../access/read/userDeviceHeads";
import { MemberKeysStaleError } from "./memberKeysStaleError";

function envelopeMatchesCarriedOver(
  envelope: PrincipalStateMemberEnvelope,
  carried: PrincipalStateMemberEnvelope | undefined,
): boolean {
  return (
    carried !== undefined &&
    carried.userId === envelope.userId &&
    carried.userDeviceStateHash === envelope.userDeviceStateHash &&
    carried.userKeyEpoch === envelope.userKeyEpoch &&
    carried.memberKeyFingerprint === envelope.memberKeyFingerprint &&
    carried.kemCipherText === envelope.kemCipherText &&
    carried.wrappedKey === envelope.wrappedKey
  );
}

/**
 * Refuses an envelope that does not match the device state which it cites.
 * Returns whether it matches, but wraps for a key that the member no longer uses.
 */
async function isEnvelopeForOlderKey(input: {
  readonly carriedOverEnvelope?: PrincipalStateMemberEnvelope | undefined;
  readonly userId: string;
  readonly envelope: PrincipalStateMemberEnvelope | undefined;
  readonly deviceHead: CurrentUserDeviceHead | undefined;
  readonly citedUserStates: ReadonlyMap<string, StoredUserDeviceStateRef>;
}): Promise<boolean> {
  const { carriedOverEnvelope, userId, envelope, deviceHead, citedUserStates } =
    input;
  if (!envelope || !deviceHead) {
    throwPrincipalPolicyValidationError(
      "invalid_artifact",
      `Principal member envelope identity key mismatch for ${userId}`,
    );
  }
  const citedState =
    deviceHead.stateHash === envelope.userDeviceStateHash
      ? deviceHead
      : citedUserStates.get(
          userDeviceStateRefKey(envelope.userId, envelope.userDeviceStateHash),
        );
  if (!citedState) {
    throwPrincipalPolicyValidationError(
      "invalid_artifact",
      `Principal member envelope identity key mismatch for ${userId}`,
    );
  }
  const citedEncryptionFingerprint = await toFingerprint(
    base64ToBytes(citedState.userEncryptionPublicKey),
  );
  if (
    citedState.keyEpoch !== envelope.userKeyEpoch ||
    citedState.userEncryptionKeyFingerprint !== citedEncryptionFingerprint ||
    envelope.memberKeyFingerprint !== citedEncryptionFingerprint
  ) {
    throwPrincipalPolicyValidationError(
      "invalid_artifact",
      `Principal member envelope identity key mismatch for ${userId}`,
    );
  }
  if (envelopeMatchesCarriedOver(envelope, carriedOverEnvelope)) {
    return false;
  }
  const currentEncryptionFingerprint = await toFingerprint(
    base64ToBytes(deviceHead.userEncryptionPublicKey),
  );
  return (
    deviceHead.keyEpoch !== envelope.userKeyEpoch ||
    deviceHead.userEncryptionKeyFingerprint !== currentEncryptionFingerprint ||
    envelope.memberKeyFingerprint !== currentEncryptionFingerprint
  );
}

type RegisteredIdentity = Awaited<
  ReturnType<typeof listRegisteredUserIdentityKeys>
>[number];

async function assertRegisteredIdentity(
  member: PrincipalProjectionMember,
  identity: RegisteredIdentity | undefined,
  identityTrustDomain: string,
): Promise<void> {
  if (!identity) {
    throwPrincipalPolicyValidationError(
      "invalid_artifact",
      `Missing registered principal member identity ${member.userId}`,
    );
  }
  const signingPublicKey = base64ToBytes(identity.signingPublicKey);
  const encapsulationPublicKey = base64ToBytes(identity.encapsulationPublicKey);
  const [bundleFingerprint, signingFingerprint, encapsulationFingerprint] =
    await Promise.all([
      computeUserIdentityBundleFingerprint({
        identityTrustDomain,
        userId: member.userId,
        signingPublicKey,
        encapsulationPublicKey,
      }),
      toFingerprint(signingPublicKey),
      toFingerprint(encapsulationPublicKey),
    ]);
  if (
    member.identityBundleFingerprint !== bundleFingerprint ||
    identity.signingKeyFingerprint !== signingFingerprint ||
    identity.encapsulationKeyFingerprint !== encapsulationFingerprint
  ) {
    throwPrincipalPolicyValidationError(
      "invalid_artifact",
      `Principal member identity bundle mismatch for ${member.userId}`,
    );
  }
}

/** Validate every admission against actual registered keys, not unsigned fingerprint columns. */
export async function assertPrincipalIdentityBundles(input: {
  readonly executor: DatabaseSession;
  readonly identityTrustDomain: string;
  readonly loadCarriedOverEnvelopes?:
    | (() => Promise<ReadonlyMap<string, PrincipalStateMemberEnvelope>>)
    | undefined;
  readonly projection: readonly PrincipalProjectionMember[];
  readonly memberEnvelopes: readonly PrincipalStateMemberEnvelope[];
}): Promise<void> {
  if (!input.identityTrustDomain)
    throw new Error("Principal policy identity trust domain is required");
  const memberUserIds = input.projection.map((member) => member.userId);
  const keys = await listRegisteredUserIdentityKeys(
    input.executor,
    memberUserIds,
  );
  const currentUserDeviceHeads = await loadCurrentUserDeviceHeads(
    input.executor,
    memberUserIds,
  );
  const nonHeadCitations = input.memberEnvelopes
    .filter((envelope) => {
      const head = currentUserDeviceHeads.get(envelope.userId);
      return !head || head.stateHash !== envelope.userDeviceStateHash;
    })
    .map((envelope) => ({
      stateHash: envelope.userDeviceStateHash,
      userId: envelope.userId,
    }));
  const citedUserStates =
    nonHeadCitations.length > 0
      ? await loadUserDeviceStatesByHash(input.executor, nonHeadCitations)
      : new Map<string, StoredUserDeviceStateRef>();
  const hasPotentialStaleEpoch =
    input.loadCarriedOverEnvelopes !== undefined &&
    input.memberEnvelopes.some((envelope) => {
      const head = currentUserDeviceHeads.get(envelope.userId);
      return (
        head !== undefined &&
        (head.keyEpoch !== envelope.userKeyEpoch ||
          head.userEncryptionKeyFingerprint !== envelope.memberKeyFingerprint)
      );
    });
  const carriedOverEnvelopes = hasPotentialStaleEpoch
    ? await input.loadCarriedOverEnvelopes?.()
    : undefined;
  const identities = new Map(keys.map((key) => [key.userId, key]));
  const envelopes = new Map(
    input.memberEnvelopes.map((envelope) => [envelope.userId, envelope]),
  );
  const withNewerKeys: string[] = [];
  for (const member of input.projection) {
    await assertRegisteredIdentity(
      member,
      identities.get(member.userId),
      input.identityTrustDomain,
    );
    const isForOlderKey = await isEnvelopeForOlderKey({
      carriedOverEnvelope: carriedOverEnvelopes?.get(member.userId),
      citedUserStates,
      deviceHead: currentUserDeviceHeads.get(member.userId),
      envelope: envelopes.get(member.userId),
      userId: member.userId,
    });
    if (isForOlderKey) withNewerKeys.push(member.userId);
  }
  if (withNewerKeys.length > 0) throw new MemberKeysStaleError(withNewerKeys);
}
