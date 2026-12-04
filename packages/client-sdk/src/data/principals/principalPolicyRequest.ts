import {
  buildPrincipalStateSigningInput,
  type EncapsulationKeyPair,
  encodeBuiltinGroupMetadata,
  encryptGroupMetadata,
  type GroupMetadataKey,
  generateKemSeedAndKeyPair,
  normalizePrincipalContainerGrants,
  normalizePrincipalProjectionMembers,
  type PrincipalContainerGrant,
  type PrincipalPolicyExternalAuthority,
  readGroupMetadata,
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
import { createPrincipalProjectionMember } from "../principalContracts/principalIdentityCommitments";
import type { UserEncryptionKeyTarget } from "../trustedUserIdentity";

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
 * deliberately refuses ZWJ emoji sequences as well. One predicate serves the
 * signing-time and the share-time refusal so the two cannot drift.
 */
function hasForbiddenGroupNameCharacter(name: string): boolean {
  return /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/u.test(name);
}

/**
 * The comparison key for a group display name: width- and compatibility-
 * normalized, stripped of control, format, and default-ignorable characters,
 * whitespace-collapsed, and case-folded. Two names that a user cannot tell
 * apart in a picker must compare equal, or a look-alike name would slip past
 * the share-time binding. Cross-script homoglyphs (Latin "A" against Greek
 * "Α") are not folded: that needs the UTS #39 confusables table, and both
 * names would still have to be signed groups the organization's own admins
 * created.
 */
export function canonicalGroupNameKey(name: string): string {
  return (
    name
      .normalize("NFKC")
      .replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
      .replace(/\s+/gu, " ")
      .trim()
      .toLocaleLowerCase("en-US")
      // Case folding can leave the string un-normalized (U+0130 lowercases to
      // "i" plus a combining dot), so normalize once more after it.
      .normalize("NFKC")
  );
}

type GroupPolicyNameInput = Pick<
  PrincipalPolicyBundleResponse,
  "currentState" | "currentPayload"
>;

export type GroupPolicyNameReader = (
  bundle: GroupPolicyNameInput,
) => Promise<string>;

/** Read only after the policy and its organization-directory binding verify. */
export async function readGroupPolicyPayloadName(
  bundle: GroupPolicyNameInput,
  readEncryptedName?: GroupPolicyNameReader,
): Promise<string> {
  const metadata = readGroupMetadata(bundle.currentPayload.ciphertext);
  if ("role" in metadata)
    return metadata.role === "admins" ? "Admins" : "Members";
  if (!readEncryptedName)
    throw new Error("Group metadata decryption context is unavailable");
  return readEncryptedName(bundle);
}

/** One binding predicate for every operation selected by a read-model label. */
export async function groupPolicyNameMismatch(
  bundle: GroupPolicyNameInput,
  expectedGroupName: string,
  readEncryptedName?: GroupPolicyNameReader,
): Promise<"forbidden_characters" | "name_mismatch" | null> {
  if (hasForbiddenGroupNameCharacter(expectedGroupName)) {
    return "forbidden_characters";
  }
  const signedName = await readGroupPolicyPayloadName(
    bundle,
    readEncryptedName,
  );
  if (hasForbiddenGroupNameCharacter(signedName)) return "forbidden_characters";
  return canonicalGroupNameKey(signedName) ===
    canonicalGroupNameKey(expectedGroupName)
    ? null
    : "name_mismatch";
}

export async function signedGroupPolicyRequest(input: {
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

/**
 * Members at bootstrap holds the registering user alone.
 *
 * It used to also contain the Admins group as a nested member, so that admins
 * were implicitly members. Principals contain only users now, so an admin is an
 * ordinary Members entry — and bootstrap has exactly one user, who is that
 * admin.
 */
export async function buildInitialMemberGroupPolicyRequest(input: {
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
  readonly creatorUserEncryptionKey: UserEncryptionKeyTarget;
  readonly groupId: string;
  readonly grants?: readonly PrincipalContainerGrant[] | undefined;
  readonly signerDeviceId?: string | undefined;
  readonly signerUserId: string;
  readonly signingFingerprint: string;
  readonly signingKeyPair: Pick<SigningKeyPair, "signingPublicKey"> &
    Partial<Pick<SigningKeyPair, "signingPrivateKey">>;
}): Promise<CreateOrganizationGroupRequest> {
  return buildInitialGroupPolicyRequest({
    ...input,
    name: "Members",
    builtinRole: "members",
  });
}
