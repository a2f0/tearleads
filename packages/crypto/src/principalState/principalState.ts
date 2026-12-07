import { PrincipalCollectionKind } from "@tearleads/core";
import { bytesToBase64 } from "@tearleads/encoding";
import { encodeArtifactJson } from "../keying/core/artifactJson";
import { digestHex, recordArtifactBound } from "../keying/core/coreKeying";
import { throwCoreRefusal } from "../keying/core/coreRefusal";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import { toFingerprint } from "../primitives/fingerprint";
import { sign } from "../signing/sign";
import {
  normalizePrincipalCollection,
  type PrincipalCollection,
  principalCollectionRoot,
} from "./principalCollectionKeying";
import { computePrincipalContainerGrantRoot } from "./principalContainerGrants";
import { computePrincipalMemberEnvelopesRoot } from "./principalMemberEnvelopes";
import { throwPrincipalPolicyValidationError } from "./principalPolicyValidationError";
import type {
  ManagedRecipientPrincipalType,
  PrincipalProjectionMember,
  PrincipalProjectionRole,
  PrincipalStateHeaderInput,
  PrincipalStateMember,
  PrincipalStateSigningInput,
  SignedPrincipalState,
  UnsignedPrincipalState,
} from "./principalStateTypes";

/*
 * Principal states are normalized, framed, and hashed by `@tearleads/core`
 * (`keying/principal` there). What is here carries a state or a collection
 * across and gives back what the core answered.
 */

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder();

export type {
  ManagedRecipientPrincipalType,
  PrincipalContainerGrant,
  PrincipalContainerGrantAccessLevel,
  PrincipalProjectionMember,
  PrincipalProjectionRole,
  PrincipalStateExternalAuthority,
  PrincipalStateHeaderInput,
  PrincipalStateMember,
  PrincipalStateMemberEnvelope,
  PrincipalStateMembershipMode,
  PrincipalStateSigningInput,
  SignedPrincipalState,
  UnsignedPrincipalState,
} from "./principalStateTypes";

/** A principal state is one record of scalar fields and one small object. */
export const PRINCIPAL_STATE_BOUND = recordArtifactBound("principal state");

export function toUnsignedPrincipalState(
  state: UnsignedPrincipalState,
): UnsignedPrincipalState {
  return {
    principalType: state.principalType,
    principalId: state.principalId,
    version: state.version,
    prevStateHash: state.prevStateHash,
    keyEpoch: state.keyEpoch,
    encapsulationPublicKey: state.encapsulationPublicKey,
    keyFingerprint: state.keyFingerprint,
    membershipMode: state.membershipMode,
    membershipRoot: state.membershipRoot,
    memberEnvelopesRoot: state.memberEnvelopesRoot,
    projectionRoot: state.projectionRoot,
    grantRoot: state.grantRoot,
    payloadCiphertextHash: state.payloadCiphertextHash,
    memberCount: state.memberCount,
    grantCount: state.grantCount,
    externalAuthority: state.externalAuthority,
    signedAt: state.signedAt,
    signerDeviceId: state.signerDeviceId,
    signerUserId: state.signerUserId,
    signerUserKeyFingerprint: state.signerUserKeyFingerprint,
  };
}

/**
 * The state a frame is of. A frame is the JSON text of a normalized state's
 * fields behind its domain, so the state is those fields.
 */
export function principalStateOfFrame(
  frame: Uint8Array,
): UnsignedPrincipalState {
  const {
    domain: _domain,
    ...state
  }: { domain: string } & UnsignedPrincipalState = JSON.parse(
    TEXT_DECODER.decode(frame),
  );
  return state;
}

/**
 * The bytes a principal state's signature and hash cover, once the core has
 * accepted the state: `encodeUnsignedPrincipalState` of the normalized state.
 */
function principalStateFrame(state: UnsignedPrincipalState): Uint8Array {
  const { outcome } = principalKeyingClient.normalizePrincipalState({
    state: encodeArtifactJson(
      toUnsignedPrincipalState(state),
      PRINCIPAL_STATE_BOUND,
    ),
  });
  return outcome.case === "frame"
    ? outcome.value
    : throwCoreRefusal(outcome.value);
}

/**
 * The bytes a normalized principal state is signed over. The core frames a
 * state only as it normalizes it, so a state that is not normalized is
 * refused here where it once was encoded as it stood.
 */
export function encodeUnsignedPrincipalState(
  state: UnsignedPrincipalState,
): Uint8Array {
  return principalStateFrame(state);
}

export async function normalizeUnsignedPrincipalState(
  state: UnsignedPrincipalState,
): Promise<UnsignedPrincipalState> {
  return principalStateOfFrame(principalStateFrame(state));
}

export function isManagedRecipientPrincipalType(
  value: string,
): value is ManagedRecipientPrincipalType {
  return value === "group" || value === "organization";
}

export function isPrincipalProjectionRole(
  value: string,
): value is PrincipalProjectionRole {
  return value === "member" || value === "admin";
}

/** Members and projection members are a few dozen characters of JSON each. */
const SMALL_ITEM_RUN_LENGTH = 2048;

const MEMBERS: PrincipalCollection<PrincipalStateMember> = {
  kind: PrincipalCollectionKind.MEMBERS,
  runLength: SMALL_ITEM_RUN_LENGTH,
  pick: (member) => ({ userId: member.userId }),
  key: (member) => member.userId,
  refuseOversize: () =>
    throwPrincipalPolicyValidationError(
      "invalid_shape",
      "Principal state members are larger than a keying request carries",
    ),
};

const PROJECTION: PrincipalCollection<PrincipalProjectionMember> = {
  kind: PrincipalCollectionKind.PROJECTION,
  runLength: SMALL_ITEM_RUN_LENGTH,
  pick: (member) => ({
    userId: member.userId,
    role: member.role,
    identityBundleFingerprint: member.identityBundleFingerprint,
  }),
  key: (member) => member.userId,
  refuseOversize: () =>
    throwPrincipalPolicyValidationError(
      "invalid_shape",
      "Principal projection is larger than a keying request carries",
    ),
};

export function normalizePrincipalStateMembers(
  members: ReadonlyArray<PrincipalStateMember>,
): PrincipalStateMember[] {
  return normalizePrincipalCollection(MEMBERS, members);
}

export function derivePrincipalProjectionMembers(
  members: ReadonlyArray<
    Pick<PrincipalProjectionMember, "userId" | "identityBundleFingerprint">
  >,
): PrincipalProjectionMember[] {
  return normalizePrincipalProjectionMembers(
    members.map((member) => ({ ...member, role: "member" })),
  );
}

export function normalizePrincipalProjectionMembers(
  members: ReadonlyArray<PrincipalProjectionMember>,
): PrincipalProjectionMember[] {
  return normalizePrincipalCollection(PROJECTION, members);
}

export async function computePrincipalMembershipRoot(
  members: ReadonlyArray<PrincipalStateMember>,
): Promise<string> {
  return principalCollectionRoot(MEMBERS, members);
}

export async function computePrincipalProjectionRoot(
  members: ReadonlyArray<PrincipalProjectionMember>,
): Promise<string> {
  return principalCollectionRoot(PROJECTION, members);
}

export async function computePrincipalStatePayloadCiphertextHash(
  ciphertext: string,
): Promise<string> {
  // SHA-256 of text, with no rule of its own: the same digest as a key
  // fingerprint, which stays on WebCrypto because it is faster there.
  return toFingerprint(TEXT_ENCODER.encode(ciphertext));
}

export async function buildPrincipalStateSigningInput(
  input: PrincipalStateHeaderInput,
): Promise<PrincipalStateSigningInput> {
  return {
    principalType: input.principalType,
    principalId: input.principalId,
    version: input.version,
    prevStateHash: input.prevStateHash,
    keyEpoch: input.keyEpoch,
    encapsulationPublicKey: input.encapsulationPublicKey,
    keyFingerprint: input.keyFingerprint,
    membershipMode: "projection",
    membershipRoot: await computePrincipalMembershipRoot(input.members),
    memberEnvelopesRoot: await computePrincipalMemberEnvelopesRoot(
      input.memberEnvelopes,
    ),
    projectionRoot: await computePrincipalProjectionRoot(input.projection),
    grantRoot: await computePrincipalContainerGrantRoot(input.grants),
    payloadCiphertextHash: await computePrincipalStatePayloadCiphertextHash(
      input.payloadCiphertext,
    ),
    memberCount: input.projection.length,
    grantCount: input.grants.length,
    externalAuthority: input.externalAuthority,
    signedAt: input.signedAt,
    signerDeviceId: input.signerDeviceId,
    signerUserId: input.signerUserId,
    signerUserKeyFingerprint: input.signerUserKeyFingerprint,
  };
}

export async function serializeUnsignedPrincipalState(
  state: UnsignedPrincipalState,
): Promise<string> {
  return TEXT_DECODER.decode(principalStateFrame(state));
}

export async function computePrincipalStateHash(
  state: UnsignedPrincipalState,
): Promise<string> {
  return digestHex(
    principalKeyingClient.principalStateHash({
      state: encodeArtifactJson(
        toUnsignedPrincipalState(state),
        PRINCIPAL_STATE_BOUND,
      ),
    }).outcome,
  );
}

export async function signPrincipalState(
  state: PrincipalStateSigningInput,
  secretKey: Uint8Array,
): Promise<SignedPrincipalState> {
  const frame = principalStateFrame(state);
  return {
    ...principalStateOfFrame(frame),
    signature: bytesToBase64(sign(frame, secretKey)),
  };
}
