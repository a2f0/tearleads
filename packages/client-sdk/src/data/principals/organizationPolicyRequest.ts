import {
  buildPrincipalStateSigningInput,
  generateKemSeedAndKeyPair,
  type ReferencedPrincipalHead,
  type SigningKeyPair,
  signPrincipalState,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { RegistrationRequest } from "@tearleads/validators/request";
import { encodeOrganizationAuthorityDescriptor } from "../principalContracts/organizationAuthorityDescriptor";
import { createPrincipalProjectionMember } from "../principalContracts/principalIdentityCommitments";
import type { UserEncryptionKeyTarget } from "../trustedUserIdentity";

async function resolveInitialOrganizationSigner(input: {
  readonly artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
      }
    | null
    | undefined;
  readonly signerDeviceId?: string | undefined;
  readonly signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
}) {
  const signingPrivateKey =
    input.artifactSigner?.privateKey ?? input.signingKeyPair.signingPrivateKey;
  if (!signingPrivateKey) {
    throw new Error(
      "Initial organization policy requires an artifact signer or signing private key",
    );
  }
  return {
    signerDeviceId:
      input.artifactSigner?.deviceName ?? input.signerDeviceId ?? "root",
    signerUserKeyFingerprint:
      input.artifactSigner?.fingerprint ??
      (await toFingerprint(input.signingKeyPair.signingPublicKey)),
    signingPrivateKey,
  };
}

export async function buildInitialOrganizationPolicyRequest(input: {
  identityTrustDomain: string;
  adminGroupId: string;
  artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
      }
    | null
    | undefined;
  groupHeads: readonly ReferencedPrincipalHead[];
  encapsulationPublicKey: Uint8Array;
  memberGroupId: string;
  organizationId: string;
  signerDeviceId?: string | undefined;
  signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
  userEncryptionKey: UserEncryptionKeyTarget;
  userId: string;
}): Promise<RegistrationRequest["initialOrganizationPolicy"]> {
  const organizationKem = generateKemSeedAndKeyPair();
  const { signerDeviceId, signerUserKeyFingerprint, signingPrivateKey } =
    await resolveInitialOrganizationSigner(input);
  if (input.userEncryptionKey.userId !== input.userId) {
    throw new Error(
      "Initial organization policy user encryption key does not match user",
    );
  }
  const projection = [
    await createPrincipalProjectionMember(
      {
        userId: input.userId,
        identityTrustDomain: input.identityTrustDomain,
        signingPublicKey: input.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: input.encapsulationPublicKey,
      },
      "admin",
    ),
  ];
  const payloadCiphertext = encodeOrganizationAuthorityDescriptor({
    version: 2,
    organizationId: input.organizationId,
    adminGroupId: input.adminGroupId,
    memberGroupId: input.memberGroupId,
    groupHeads: input.groupHeads.map((head) => {
      if (head.principalType !== "group") {
        throw new Error("Organization directory can contain only group heads");
      }
      return { ...head, principalType: "group" };
    }),
  });
  const [memberEnvelope] = await wrapDekForRecipients(
    organizationKem.secretKey,
    [input.userEncryptionKey.publicKey],
  );

  if (!memberEnvelope) {
    throw new Error("Failed to wrap organization key for registering user");
  }
  const memberEnvelopes = [
    {
      userId: input.userId,
      userDeviceStateHash: input.userEncryptionKey.userDeviceStateHash,
      userKeyEpoch: input.userEncryptionKey.userKeyEpoch,
      memberKeyFingerprint: memberEnvelope.keyFingerprint,
      kemCipherText: bytesToBase64(memberEnvelope.kemCipherText),
      wrappedKey: bytesToBase64(memberEnvelope.wrappedKey),
    },
  ];
  const state = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      principalType: "organization",
      principalId: input.organizationId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(organizationKem.publicKey),
      keyFingerprint: await toFingerprint(organizationKem.publicKey),
      members: [{ userId: input.userId }],
      memberEnvelopes,
      projection,
      grants: [],
      payloadCiphertext,
      externalAuthority: null,
      signedAt: new Date().toISOString(),
      signerDeviceId,
      signerUserId: input.userId,
      signerUserKeyFingerprint,
    }),
    signingPrivateKey,
  );

  return {
    state,
    encryptedPayload: {
      ciphertext: payloadCiphertext,
    },
    projection,
    grants: [],
    memberEnvelopes,
  };
}
