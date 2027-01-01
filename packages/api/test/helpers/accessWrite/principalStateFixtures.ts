import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  toFingerprint,
  wrapDekForRecipients,
} from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import type { listCurrentPrincipalMemberRecipients } from "../../../src/access/read/principalMemberEnvelopes";
import { seedGenesisUserDeviceState } from "../auth/userDeviceStateFixtures";
import {
  signPrincipalStateBundle,
  storePrincipalState as storeVerifiedPrincipalState,
} from "../principalState";
import {
  createPrincipalStateSigner,
  signPrincipalState,
} from "../principals/principalStateStoreFixtures";

type SignPrincipalStateInput = Parameters<typeof signPrincipalState>[0];
type SigningKeyPair = ReturnType<typeof generateSigningSeedAndKeyPair>;
type KemKeyPair = ReturnType<typeof generateKemSeedAndKeyPair>;

export interface PrincipalSignerFixture {
  readonly signingPrivateKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
  readonly signerUserId: string;
  readonly signerUserKeyFingerprint: string;
}

export async function createSignedPrincipalSigner(
  signingKeys: SigningKeyPair = generateSigningSeedAndKeyPair(),
): Promise<PrincipalSignerFixture> {
  const signer = await createPrincipalStateSigner(signingKeys.signingPublicKey);
  return {
    ...signingKeys,
    ...signer,
  };
}

/** Membership in which the signer administers one ordinary member. */
export function signerWithMember(
  signer: PrincipalSignerFixture,
  memberId: string,
) {
  return {
    members: [{ userId: signer.signerUserId }, { userId: memberId }],
    projection: [
      { userId: signer.signerUserId, role: "admin" as const },
      { userId: memberId, role: "member" as const },
    ],
  };
}

export async function buildSignedPrincipalState(input: {
  readonly principalType: SignPrincipalStateInput["principalType"];
  readonly principalId?: string;
  readonly version?: number;
  readonly prevStateHash?: string | null;
  readonly keyEpoch?: number;
  readonly kemPublicKey?: Uint8Array;
  readonly members?: SignPrincipalStateInput["members"];
  readonly projection?: SignPrincipalStateInput["projection"];
  readonly externalAuthority?: SignPrincipalStateInput["externalAuthority"];
  readonly signedAt: string;
  readonly signer: PrincipalSignerFixture;
  readonly signingPrivateKey?: Uint8Array;
}) {
  const kemPublicKey =
    input.kemPublicKey ?? generateKemSeedAndKeyPair().publicKey;
  const members = input.members ?? [{ userId: input.signer.signerUserId }];
  const projection = input.projection ?? [
    { userId: input.signer.signerUserId, role: "admin" as const },
  ];
  return signPrincipalState(
    {
      principalType: input.principalType,
      principalId: input.principalId ?? crypto.randomUUID(),
      version: input.version ?? 1,
      prevStateHash: input.prevStateHash ?? null,
      keyEpoch: input.keyEpoch ?? 1,
      encapsulationPublicKey: bytesToBase64(kemPublicKey),
      keyFingerprint: await toFingerprint(kemPublicKey),
      members,
      projection,
      signedAt: input.signedAt,
      signerUserId: input.signer.signerUserId,
      signerUserKeyFingerprint: input.signer.signerUserKeyFingerprint,
      ...(input.externalAuthority !== undefined
        ? { externalAuthority: input.externalAuthority }
        : {}),
    },
    input.signingPrivateKey ?? input.signer.signingPrivateKey,
  );
}

export async function storeSignedPrincipalState(
  input: Parameters<typeof buildSignedPrincipalState>[0],
) {
  const signedState = await buildSignedPrincipalState(input);
  return storeVerifiedPrincipalState(signedState, db);
}

export interface RecipientUserFixture extends SigningKeyPair {
  readonly signerUserId: string;
  readonly signerUserKeyFingerprint: string;
  readonly userDeviceStateHash: string;
  readonly userKeyEpoch: number;
  readonly userEncryptionKem: KemKeyPair;
  readonly userEncryptionKeyFingerprint: string;
}

export async function insertUserWithRecipientKey(
  userId: string,
  publicKey: Uint8Array,
  signingKeys: SigningKeyPair = generateSigningSeedAndKeyPair(),
): Promise<RecipientUserFixture> {
  const fingerprint = await toFingerprint(signingKeys.signingPublicKey);

  await db.insert(users).values({
    id: userId,
    fingerprint,
    signingPublicKey: bytesToBase64(signingKeys.signingPublicKey),
    encapsulationPublicKey: bytesToBase64(publicKey),
    encapsulationKeyFingerprint: await toFingerprint(publicKey),
    defaultOrganizationId: crypto.randomUUID(),
  });
  const deviceState = await seedGenesisUserDeviceState({
    userId,
    signingPublicKey: signingKeys.signingPublicKey,
    signingPrivateKey: signingKeys.signingPrivateKey,
    encapsulationPublicKey: publicKey,
  });

  return {
    ...signingKeys,
    signerUserId: userId,
    signerUserKeyFingerprint: fingerprint,
    userDeviceStateHash: deviceState.stateHash,
    userKeyEpoch: deviceState.keyEpoch,
    userEncryptionKem: deviceState.userEncryptionKem,
    userEncryptionKeyFingerprint: deviceState.userEncryptionKeyFingerprint,
  };
}

type MemberEnvelopeRecipient = Awaited<
  ReturnType<typeof listCurrentPrincipalMemberRecipients>
>[number];

export async function wrapGroupMemberEnvelopes(
  groupSecretKey: Uint8Array,
  recipients: readonly RecipientUserFixture[],
) {
  const memberRecipients: readonly MemberEnvelopeRecipient[] = recipients.map(
    (recipient) => ({
      userId: recipient.signerUserId,
      userDeviceStateHash: recipient.userDeviceStateHash,
      userKeyEpoch: recipient.userKeyEpoch,
      memberKeyFingerprint: recipient.userEncryptionKeyFingerprint,
      encapsulationPublicKey: bytesToBase64(
        recipient.userEncryptionKem.publicKey,
      ),
    }),
  );
  const wrappedSecretEntries = await wrapDekForRecipients(
    groupSecretKey,
    recipients.map((recipient) => recipient.userEncryptionKem.publicKey),
  );
  return memberRecipients.map((recipient, index) => {
    const wrappedSecretEntry = wrappedSecretEntries[index];
    if (!wrappedSecretEntry) {
      throw new Error("Missing wrapped secret entry for principal member");
    }
    return {
      userId: recipient.userId,
      userDeviceStateHash: recipient.userDeviceStateHash,
      userKeyEpoch: recipient.userKeyEpoch,
      memberKeyFingerprint: recipient.memberKeyFingerprint,
      kemCipherText: bytesToBase64(wrappedSecretEntry.kemCipherText),
      wrappedKey: bytesToBase64(wrappedSecretEntry.wrappedKey),
    };
  });
}

export async function storeGroupStateWithEnvelopes(input: {
  readonly principalId: string;
  readonly version: number;
  readonly prevStateHash: string | null;
  readonly keyEpoch: number;
  readonly groupKem: KemKeyPair;
  readonly members: readonly { readonly userId: string }[];
  readonly projection: readonly {
    readonly userId: string;
    readonly role: "admin" | "member";
  }[];
  readonly memberEnvelopes: Awaited<
    ReturnType<typeof wrapGroupMemberEnvelopes>
  >;
  readonly signedAt: string;
  readonly signer: RecipientUserFixture;
}) {
  return storeVerifiedPrincipalState(
    await signPrincipalStateBundle({
      principalType: "group",
      principalId: input.principalId,
      version: input.version,
      prevStateHash: input.prevStateHash,
      keyEpoch: input.keyEpoch,
      encapsulationPublicKey: bytesToBase64(input.groupKem.publicKey),
      keyFingerprint: await toFingerprint(input.groupKem.publicKey),
      members: [...input.members],
      memberEnvelopes: input.memberEnvelopes,
      projection: [...input.projection],
      payloadCiphertext: JSON.stringify({ members: input.projection }),
      signedAt: input.signedAt,
      signerUserId: input.signer.signerUserId,
      signerUserKeyFingerprint: input.signer.signerUserKeyFingerprint,
      signingPrivateKey: input.signer.signingPrivateKey,
    }),
    db,
  );
}
