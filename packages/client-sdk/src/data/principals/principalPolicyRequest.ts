import {
  buildPrincipalStateSigningInput,
  computeUserIdentityBundleFingerprint,
  type EncapsulationKeyPair,
  encodeBuiltinGroupMetadata,
  encryptGroupMetadata,
  type GroupMetadataKey,
  generateKemSeedAndKeyPair,
  normalizePrincipalContainerGrants,
  normalizePrincipalProjectionMembers,
  type PrincipalContainerGrant,
  type PrincipalPolicyExternalAuthority,
  type PrincipalProjectionMember,
  type SigningKeyPair,
  signPrincipalState,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  CreateOrganizationGroupRequest,
  PrincipalMemberEnvelopeRequest,
  PrincipalProjectionMemberRequest,
  PutPrincipalPolicyRequest,
} from "@tearleads/validators/request";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";

export interface UserEncryptionKeyTarget {
  readonly userId: string;
  readonly userDeviceStateHash: string;
  readonly userKeyEpoch: number;
  readonly keyFingerprint: string;
  readonly publicKey: Uint8Array;
}

async function createPrincipalProjectionMember(
  identity: {
    readonly userId: string;
    readonly identityTrustDomain: string;
    readonly signingPublicKey: Uint8Array;
    readonly encapsulationPublicKey: Uint8Array;
  },
  role: "member" | "admin",
): Promise<PrincipalProjectionMember> {
  if (!identity.identityTrustDomain)
    throw new Error("Identity trust domain is unavailable");
  return {
    userId: identity.userId,
    role,
    identityBundleFingerprint:
      await computeUserIdentityBundleFingerprint(identity),
  };
}

interface BuildInitialGroupPolicyInput {
  readonly identityTrustDomain: string;
  readonly artifactSigner?:
    | {
        readonly deviceName: string;
        readonly fingerprint: string;
        readonly privateKey: Uint8Array;
      }
    | null
    | undefined;
  readonly creatorEncapsulationKeyPair?:
    | (Pick<EncapsulationKeyPair, "publicKey"> &
        Partial<Pick<EncapsulationKeyPair, "secretKey">>)
    | undefined;
  readonly creatorUserEncryptionKey?: UserEncryptionKeyTarget | undefined;
  readonly externalAuthority?:
    | PrincipalPolicyExternalAuthority["currentHead"]
    | null;
  readonly groupId: string;
  readonly grants?: readonly PrincipalContainerGrant[] | undefined;
  readonly includeSignerAsAdmin?: boolean;
  readonly name: string;
  readonly metadataKey?: GroupMetadataKey;
  readonly builtinRole?: "admins" | "members";
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
}

function projectionToStateMembers(
  projection: ReadonlyArray<PrincipalProjectionMemberRequest>,
) {
  return projection.map((member) => ({ userId: member.userId }));
}

/**
 * Code points that must never appear in a group name: control and format
 * characters (bidi overrides, zero-width joiners, newlines), lone surrogates
 * (re-encoded as U+FFFD when signed, so the signed name would no longer match
 * the one sent to the server), and every other default-ignorable code point
 * (Hangul fillers, variation selectors), which render as nothing and would
 * let one name pass for another. A group name is an identifier here, so this
 * deliberately refuses ZWJ emoji sequences as well. The engine refuses the same
 * code points when it opens a signed name (`is_forbidden_group_name_char`).
 */
function hasForbiddenGroupNameCharacter(name: string): boolean {
  return /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(name);
}

async function signedGroupPolicyRequest(input: {
  readonly currentPolicy?: Pick<PrincipalPolicyBundleResponse, "currentState">;
  readonly encapsulationPublicKey: string;
  readonly externalAuthority:
    | PrincipalPolicyExternalAuthority["currentHead"]
    | null;
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly grants: ReadonlyArray<PrincipalContainerGrant>;
  readonly memberEnvelopes: ReadonlyArray<PrincipalMemberEnvelopeRequest>;
  readonly payloadCiphertext: string;
  readonly principalId: string;
  readonly projection: ReadonlyArray<PrincipalProjectionMemberRequest>;
  readonly signedAt: string;
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: Pick<SigningKeyPair, "signingPrivateKey">;
}): Promise<PutPrincipalPolicyRequest> {
  const projection = normalizePrincipalProjectionMembers(input.projection);
  const grants = normalizePrincipalContainerGrants(input.grants);
  const payloadCiphertext = input.payloadCiphertext;
  const state = await signPrincipalState(
    await buildPrincipalStateSigningInput({
      principalType: "group",
      principalId: input.principalId,
      version: input.currentPolicy
        ? input.currentPolicy.currentState.version + 1
        : 1,
      prevStateHash: input.currentPolicy?.currentState.stateHash ?? null,
      keyEpoch: input.keyEpoch,
      encapsulationPublicKey: input.encapsulationPublicKey,
      keyFingerprint: input.keyFingerprint,
      members: projectionToStateMembers(projection),
      memberEnvelopes: [...input.memberEnvelopes],
      projection,
      grants,
      payloadCiphertext,
      externalAuthority: input.externalAuthority,
      signedAt: input.signedAt,
      signerDeviceId: input.signerDeviceId ?? "root",
      signerUserId: input.signerUserId,
      signerUserKeyFingerprint: input.signingFingerprint,
    }),
    input.signingKeyPair.signingPrivateKey,
  );

  return {
    state,
    encryptedPayload: {
      ciphertext: payloadCiphertext,
    },
    projection,
    grants,
    memberEnvelopes: [...input.memberEnvelopes],
  };
}

function resolveInitialGroupSigner(input: BuildInitialGroupPolicyInput) {
  if (input.artifactSigner) {
    return {
      signerDeviceId: input.artifactSigner.deviceName,
      signingFingerprint: input.artifactSigner.fingerprint,
      signingKeyPair: {
        signingPrivateKey: input.artifactSigner.privateKey,
      },
    };
  }
  if (!input.signingKeyPair.signingPrivateKey) {
    throw new Error(
      "Initial group policy requires an artifact signer or signing private key",
    );
  }
  return {
    signerDeviceId: input.signerDeviceId ?? "root",
    signingFingerprint: input.signingFingerprint,
    signingKeyPair: {
      signingPrivateKey: input.signingKeyPair.signingPrivateKey,
    },
  };
}

async function buildInitialGroupPayloadCiphertext(
  input: BuildInitialGroupPolicyInput,
): Promise<string> {
  const name = input.name.trim();
  // A name is compared by canonical key but displayed raw, so an invisible
  // code point would let one signed name render as another. Refuse them
  // where the name is signed.
  if (name.length === 0 || hasForbiddenGroupNameCharacter(name)) {
    throw new Error(
      "Group names must be non-empty and contain no control, format, or surrogate characters",
    );
  }
  if (input.builtinRole) {
    return encodeBuiltinGroupMetadata(input.builtinRole);
  }
  if (!input.metadataKey) {
    throw new Error("Group metadata encryption context is unavailable");
  }
  return await encryptGroupMetadata({
    key: input.metadataKey,
    groupId: input.groupId,
    name,
  });
}

async function buildInitialGroupCreatorMembership(
  input: BuildInitialGroupPolicyInput,
  groupSecretKey: Uint8Array,
): Promise<{
  readonly memberEnvelopes: PrincipalMemberEnvelopeRequest[];
  readonly projection: Awaited<
    ReturnType<typeof createPrincipalProjectionMember>
  >[];
}> {
  if (!(input.includeSignerAsAdmin ?? true)) {
    return { memberEnvelopes: [], projection: [] };
  }
  const creatorEncapsulationPublicKey =
    input.creatorEncapsulationKeyPair?.publicKey;
  if (!creatorEncapsulationPublicKey) {
    throw new Error(
      "Initial group policy requires the creator encapsulation public key",
    );
  }
  const projection = [
    await createPrincipalProjectionMember(
      {
        userId: input.signerUserId,
        identityTrustDomain: input.identityTrustDomain,
        signingPublicKey: input.signingKeyPair.signingPublicKey,
        encapsulationPublicKey: creatorEncapsulationPublicKey,
      },
      "admin",
    ),
  ];
  const creatorUserKey = input.creatorUserEncryptionKey;
  if (!creatorUserKey || creatorUserKey.userId !== input.signerUserId) {
    throw new Error(
      "Initial group policy requires the creator's verified user encryption key",
    );
  }
  const [creatorEnvelope] = await wrapDekForRecipients(groupSecretKey, [
    creatorUserKey.publicKey,
  ]);
  if (!creatorEnvelope) {
    throw new Error("Failed to wrap group key for creator");
  }
  return {
    memberEnvelopes: [
      {
        userId: input.signerUserId,
        userDeviceStateHash: creatorUserKey.userDeviceStateHash,
        userKeyEpoch: creatorUserKey.userKeyEpoch,
        memberKeyFingerprint: creatorEnvelope.keyFingerprint,
        kemCipherText: bytesToBase64(creatorEnvelope.kemCipherText),
        wrappedKey: bytesToBase64(creatorEnvelope.wrappedKey),
      },
    ],
    projection,
  };
}

export async function buildInitialGroupPolicyRequest(
  input: BuildInitialGroupPolicyInput,
): Promise<CreateOrganizationGroupRequest> {
  const groupKem = generateKemSeedAndKeyPair();
  const { memberEnvelopes, projection } =
    await buildInitialGroupCreatorMembership(input, groupKem.secretKey);
  const payloadCiphertext = await buildInitialGroupPayloadCiphertext(input);
  const policyRequest = await signedGroupPolicyRequest({
    encapsulationPublicKey: bytesToBase64(groupKem.publicKey),
    externalAuthority: input.externalAuthority ?? null,
    keyEpoch: 1,
    keyFingerprint: await toFingerprint(groupKem.publicKey),
    grants: input.grants ?? [],
    memberEnvelopes,
    payloadCiphertext,
    principalId: input.groupId,
    projection,
    signedAt: new Date().toISOString(),
    signerUserId: input.signerUserId,
    ...resolveInitialGroupSigner(input),
  });

  return {
    groupId: input.groupId,
    initialGroupPolicy: policyRequest,
  };
}
