import {
  buildPrincipalStateSigningInput,
  computeUserIdentityBundleFingerprint,
  generateKemSeedAndKeyPair,
  type PrincipalContainerGrant,
  signPrincipalState,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { API_TEST_IDENTITY_TRUST_DOMAIN } from "../principals/policyProjection";
import {
  type ArtifactSigner,
  REGISTER_SIGNED_AT,
  registrationSigner,
} from "./signing";

/** The registering user, who is a first policy's only member and its admin. */
export interface InitialPolicyMember {
  artifactSigner?: ArtifactSigner | undefined;
  encapsulationPublicKey: Uint8Array;
  identityTrustDomain?: string;
  signingPrivateKey: Uint8Array;
  signingPublicKey: Uint8Array;
  userDeviceStateHash?: string | undefined;
  userEncryptionPublicKey?: Uint8Array | undefined;
  userId: string;
  userKeyEpoch?: number | undefined;
}

/** Signs the first policy of a principal that `input`'s user registers. */
export async function signInitialPolicy(
  input: InitialPolicyMember,
  principal: {
    grants: readonly PrincipalContainerGrant[];
    payloadCiphertext: string;
    principalId: string;
    principalType: "group" | "organization";
  },
) {
  const { payloadCiphertext } = principal;
  const grants = [...principal.grants];
  const kem = generateKemSeedAndKeyPair();
  const projection = [
    {
      userId: input.userId,
      role: "admin" as const,
      identityBundleFingerprint: await computeUserIdentityBundleFingerprint({
        ...input,
        identityTrustDomain:
          input.identityTrustDomain ?? API_TEST_IDENTITY_TRUST_DOMAIN,
      }),
    },
  ];
  const wrapPublicKey =
    input.userEncryptionPublicKey ?? input.encapsulationPublicKey;
  const [memberEnvelope] = await wrapDekForRecipients(kem.secretKey, [
    wrapPublicKey,
  ]);
  if (!memberEnvelope) {
    throw new Error(
      `Failed to wrap ${principal.principalType} key for test user`,
    );
  }

  const memberEnvelopes = [
    {
      userId: input.userId,
      userDeviceStateHash: input.userDeviceStateHash ?? "0".repeat(64),
      userKeyEpoch: input.userKeyEpoch ?? 1,
      memberKeyFingerprint: await toFingerprint(wrapPublicKey),
      kemCipherText: bytesToBase64(memberEnvelope.kemCipherText),
      wrappedKey: bytesToBase64(memberEnvelope.wrappedKey),
    },
  ];
  const signer = await registrationSigner(input);
  const state = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      principalType: principal.principalType,
      principalId: principal.principalId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(kem.publicKey),
      keyFingerprint: await toFingerprint(kem.publicKey),
      members: [{ userId: input.userId }],
      memberEnvelopes,
      projection,
      grants,
      payloadCiphertext,
      externalAuthority: null,
      signedAt: REGISTER_SIGNED_AT,
      signerDeviceId: signer.signerDeviceId,
      signerUserId: signer.userId,
      signerUserKeyFingerprint: signer.signerKeyFingerprint,
    }),
    signer.signingPrivateKey,
  );

  return {
    state,
    encryptedPayload: { ciphertext: payloadCiphertext },
    projection,
    grants,
    memberEnvelopes,
  };
}
