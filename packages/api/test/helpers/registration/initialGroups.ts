import {
  buildPrincipalStateSigningInput,
  computeUserIdentityBundleFingerprint,
  encodeBuiltinGroupMetadata,
  generateKemSeedAndKeyPair,
  type PrincipalContainerGrant,
  signPrincipalState,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { CreateOrganizationGroupRequest } from "@tearleads/validators/request";
import { API_TEST_IDENTITY_TRUST_DOMAIN } from "../principals/policyProjection";
import { createSignerDeviceId, REGISTER_SIGNED_AT } from "./signing";

interface InitialGroupInput {
  artifactSigner?:
    | {
        readonly signerDeviceId: string;
        readonly signingPrivateKey: Uint8Array;
        readonly signingPublicKey: Uint8Array;
      }
    | undefined;
  identityTrustDomain?: string;
  encapsulationPublicKey: Uint8Array;
  userEncryptionPublicKey?: Uint8Array | undefined;
  userDeviceStateHash?: string | undefined;
  userKeyEpoch?: number | undefined;
  grants?: readonly PrincipalContainerGrant[] | undefined;
  groupId?: string | undefined;
  signingPrivateKey: Uint8Array;
  signingPublicKey: Uint8Array;
  userId: string;
}

export async function createInitialAdminGroupRequest(
  input: InitialGroupInput,
): Promise<CreateOrganizationGroupRequest> {
  return createInitialBuiltinGroupRequest(input, "admins", "admin");
}

// Members holds the registering user alone; the Admins group is no longer a
// nested member.
export async function createInitialMemberGroupRequest(
  input: InitialGroupInput,
): Promise<CreateOrganizationGroupRequest> {
  return createInitialBuiltinGroupRequest(input, "members", "member");
}

async function createInitialBuiltinGroupRequest(
  input: InitialGroupInput,
  builtin: "admins" | "members",
  label: "admin" | "member",
): Promise<CreateOrganizationGroupRequest> {
  const groupId = input.groupId ?? crypto.randomUUID();
  const groupKem = generateKemSeedAndKeyPair();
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
  const payloadCiphertext = encodeBuiltinGroupMetadata(builtin);
  const wrapPublicKey =
    input.userEncryptionPublicKey ?? input.encapsulationPublicKey;
  const [memberEnvelope] = await wrapDekForRecipients(groupKem.secretKey, [
    wrapPublicKey,
  ]);

  if (!memberEnvelope) {
    throw new Error(`Failed to wrap ${label} group key for test user`);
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
  const signerPublicKey =
    input.artifactSigner?.signingPublicKey ?? input.signingPublicKey;
  const signerPrivateKey =
    input.artifactSigner?.signingPrivateKey ?? input.signingPrivateKey;
  const signerUserKeyFingerprint = await toFingerprint(signerPublicKey);
  const state = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      principalType: "group",
      principalId: groupId,
      version: 1,
      prevStateHash: null,
      keyEpoch: 1,
      encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
      keyFingerprint: await toFingerprint(groupKem.publicKey),
      members: [{ userId: input.userId }],
      memberEnvelopes,
      projection,
      grants: [...(input.grants ?? [])],
      payloadCiphertext,
      externalAuthority: null,
      signedAt: REGISTER_SIGNED_AT,
      signerDeviceId:
        input.artifactSigner?.signerDeviceId ??
        createSignerDeviceId(signerUserKeyFingerprint),
      signerUserId: input.userId,
      signerUserKeyFingerprint,
    }),
    signerPrivateKey,
  );

  return {
    groupId,
    initialGroupPolicy: {
      state,
      encryptedPayload: {
        ciphertext: payloadCiphertext,
      },
      projection,
      grants: [...(input.grants ?? [])],
      memberEnvelopes,
    },
  };
}
