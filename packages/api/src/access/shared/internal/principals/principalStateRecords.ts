import {
  principalMemberEnvelopes,
  principalMembershipProjection,
  principalStatePayloads,
  principalStates,
} from "@tearleads/api-shared/schema";
import {
  type ManagedRecipientPrincipalType,
  normalizePrincipalContainerGrants,
  normalizePrincipalProjectionMembers,
  type PrincipalContainerGrant,
  type PrincipalProjectionMember,
  type PrincipalProjectionRole,
  type PrincipalStateMemberEnvelope,
  type SignedPrincipalState,
} from "@tearleads/crypto";
import { type AnyColumn, and, eq, inArray, type SQL } from "drizzle-orm";
import { z } from "zod";

export interface StoredPrincipalState extends SignedPrincipalState {
  stateHash: string;
  createdAt: Date;
}

export interface StoredPrincipalStatePayload {
  principalType: ManagedRecipientPrincipalType;
  principalId: string;
  stateHash: string;
  ciphertext: string;
  createdAt: Date;
}

export interface StoredPrincipalProjectionMember {
  principalType: ManagedRecipientPrincipalType;
  principalId: string;
  stateHash: string;
  userId: string;
  role: PrincipalProjectionRole;
  identityBundleFingerprint: string;
  createdAt: Date;
}

export interface StoredPrincipalStateChainEntry {
  state: StoredPrincipalState;
  projection: StoredPrincipalProjectionMember[];
  grants: PrincipalContainerGrant[];
}

/** Only the ciphertext: the signed state commits to its hash (#2903 P23). */
export interface PrincipalStatePayloadInput {
  ciphertext: string;
}

export interface PrincipalStateBundleInput {
  state: SignedPrincipalState;
  encryptedPayload: PrincipalStatePayloadInput;
  projection: PrincipalProjectionMember[];
  grants: PrincipalContainerGrant[];
  memberEnvelopes: PrincipalStateMemberEnvelope[];
}

export interface PrincipalStateExternalSignerAuthorizationInput {
  currentState: StoredPrincipalState | null;
  normalizedInput: PrincipalStateBundleInput;
  previousProjection: StoredPrincipalProjectionMember[] | null;
  signerUserId: string;
}

export interface PrincipalStateReference {
  readonly principalType: ManagedRecipientPrincipalType;
  readonly principalId: string;
  readonly version: number;
  readonly keyEpoch: number;
  readonly stateHash: string;
  readonly keyFingerprint: string;
}

export const principalStateSelect = (() => {
  const {
    principalType,
    principalId,
    version,
    prevStateHash,
    keyEpoch,
    encapsulationPublicKey,
    keyFingerprint,
    membershipMode,
    membershipRoot,
    memberEnvelopesRoot,
    projectionRoot,
    grantRoot,
    payloadCiphertextHash,
    memberCount,
    grantCount,
    externalAuthority,
    signedAt,
    signerUserId,
    signerDeviceId,
    signerUserKeyFingerprint,
    signature,
    stateHash,
    createdAt,
  } = principalStates;
  return {
    principalType,
    principalId,
    version,
    prevStateHash,
    keyEpoch,
    encapsulationPublicKey,
    keyFingerprint,
    membershipMode,
    membershipRoot,
    memberEnvelopesRoot,
    projectionRoot,
    grantRoot,
    payloadCiphertextHash,
    memberCount,
    grantCount,
    externalAuthority,
    signedAt,
    signerUserId,
    signerDeviceId,
    signerUserKeyFingerprint,
    signature,
    stateHash,
    createdAt,
  } as const;
})();

export const principalStatePayloadSelect = (() => {
  const { principalType, principalId, stateHash, ciphertext, createdAt } =
    principalStatePayloads;
  return {
    principalType,
    principalId,
    stateHash,
    ciphertext,
    createdAt,
  } as const;
})();

export const principalProjectionMemberSelect = (() => {
  const {
    principalType,
    principalId,
    stateHash,
    userId,
    role,
    identityBundleFingerprint,
    createdAt,
  } = principalMembershipProjection;
  return {
    principalType,
    principalId,
    stateHash,
    userId,
    role,
    identityBundleFingerprint,
    createdAt,
  } as const;
})();

export const principalMemberEnvelopeSelect = (() => {
  const {
    principalType,
    principalId,
    stateHash,
    epoch,
    userId,
    userDeviceStateHash,
    userKeyEpoch,
    memberKeyFingerprint,
    kemCipherText,
    wrappedKey,
    createdAt,
  } = principalMemberEnvelopes;
  return {
    principalType,
    principalId,
    stateHash,
    epoch,
    userId,
    userDeviceStateHash,
    userKeyEpoch,
    memberKeyFingerprint,
    kemCipherText,
    wrappedKey,
    createdAt,
  } as const;
})();

interface PrincipalStateScopedTable {
  readonly principalId: AnyColumn;
  readonly principalType: AnyColumn;
  readonly stateHash: AnyColumn;
}

export function principalStateKeyWhere(
  table: PrincipalStateScopedTable,
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
): SQL | undefined {
  return and(
    eq(table.principalType, principalType),
    eq(table.principalId, principalId),
    eq(table.stateHash, stateHash),
  );
}

export function principalStateBatchWhere(
  table: PrincipalStateScopedTable,
  principalType: ManagedRecipientPrincipalType,
  principalIds: readonly string[],
  stateHashes: readonly string[],
): SQL | undefined {
  return and(
    eq(table.principalType, principalType),
    inArray(table.principalId, principalIds),
    inArray(table.stateHash, stateHashes),
  );
}

interface PrincipalStateRow extends Omit<SignedPrincipalState, "signedAt"> {
  signedAt: Date;
  stateHash: string;
  createdAt: Date;
}

type PrincipalProjectionMemberRow = StoredPrincipalProjectionMember;

function pickSignedPrincipalState(
  {
    principalType,
    principalId,
    version,
    prevStateHash,
    keyEpoch,
    encapsulationPublicKey,
    keyFingerprint,
    membershipMode,
    membershipRoot,
    memberEnvelopesRoot,
    projectionRoot,
    grantRoot,
    payloadCiphertextHash,
    memberCount,
    grantCount,
    externalAuthority,
    signerUserId,
    signerDeviceId,
    signerUserKeyFingerprint,
    signature,
  }: Omit<SignedPrincipalState, "signedAt">,
  signedAt: string,
): SignedPrincipalState {
  return {
    principalType,
    principalId,
    version,
    prevStateHash,
    keyEpoch,
    encapsulationPublicKey,
    keyFingerprint,
    membershipMode,
    membershipRoot,
    memberEnvelopesRoot,
    projectionRoot,
    grantRoot,
    payloadCiphertextHash,
    memberCount,
    grantCount,
    externalAuthority,
    signedAt,
    signerUserId,
    signerDeviceId,
    signerUserKeyFingerprint,
    signature,
  };
}

export function toStoredPrincipalState(
  row: PrincipalStateRow,
): StoredPrincipalState {
  return {
    ...pickSignedPrincipalState(row, row.signedAt.toISOString()),
    stateHash: row.stateHash,
    createdAt: row.createdAt,
  };
}

const storedPrincipalContainerGrantsSchema = z.array(
  z.object({
    accessLevel: z.enum(["admin", "read", "write"]),
    containerId: z.string(),
  }),
);

/** A state row's stored grant set; malformed storage fails closed. */
export function readStoredPrincipalContainerGrants(
  value: unknown,
): PrincipalContainerGrant[] {
  const grants = storedPrincipalContainerGrantsSchema.safeParse(value);
  if (grants.success) return grants.data;
  // An issue inside the list names an entry; one at its root, the list.
  if (grants.error.issues[0]?.path.length)
    throw new Error("Stored principal container grant is invalid");
  throw new Error("Stored principal container grants are invalid");
}

export function toStoredProjectionMember({
  principalType,
  principalId,
  stateHash,
  userId,
  role,
  identityBundleFingerprint,
  createdAt,
}: PrincipalProjectionMemberRow): StoredPrincipalProjectionMember {
  return {
    principalType,
    principalId,
    stateHash,
    userId,
    role,
    identityBundleFingerprint,
    createdAt,
  };
}

export function normalizePrincipalStateWriteInput(
  input: PrincipalStateBundleInput,
): PrincipalStateBundleInput {
  return {
    state: pickSignedPrincipalState(input.state, input.state.signedAt),
    encryptedPayload: { ciphertext: input.encryptedPayload.ciphertext },
    projection: normalizePrincipalProjectionMembers(input.projection),
    grants: normalizePrincipalContainerGrants(input.grants),
    memberEnvelopes: input.memberEnvelopes.map(
      ({
        userId,
        userDeviceStateHash,
        userKeyEpoch,
        memberKeyFingerprint,
        kemCipherText,
        wrappedKey,
      }) => ({
        userId,
        userDeviceStateHash,
        userKeyEpoch,
        memberKeyFingerprint,
        kemCipherText,
        wrappedKey,
      }),
    ),
  };
}

export function projectionMemberKey(member: PrincipalProjectionMember): string {
  return `${member.userId}:${member.role}:${member.identityBundleFingerprint}`;
}

export function principalStateProjectionKey(input: {
  readonly principalId: string;
  readonly stateHash: string;
}): string {
  return `${input.principalId}:${input.stateHash}`;
}

export function principalStateReferenceKey(input: {
  readonly principalType: ManagedRecipientPrincipalType;
  readonly principalId: string;
  readonly stateHash: string;
}): string {
  return `${input.principalType}:${input.principalId}:${input.stateHash}`;
}
