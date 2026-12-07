import { bytesToBase64 } from "@tearleads/encoding";
import { encodeArtifactJson } from "../keying/core/artifactJson";
import { digestHex, recordArtifactBound } from "../keying/core/coreKeying";
import { throwCoreRefusal } from "../keying/core/coreRefusal";
import { principalKeyingClient } from "../keying/core/principalKeyingClient";
import { toFingerprint } from "../primitives/fingerprint";
import { sign } from "../signing/sign";
import { computePrincipalContainerGrantRoot } from "./principalContainerGrants";
import { computePrincipalMemberEnvelopesRoot } from "./principalMemberEnvelopes";
import { throwPrincipalPolicyValidationError } from "./principalPolicyValidationError";
import {
  comparePrincipalProjectionMembers,
  comparePrincipalStateMembers,
  hasDuplicateNormalizedPrincipalProjectionMembers,
  hasDuplicateNormalizedPrincipalStateMembers,
} from "./principalStateMembers";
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
 * A principal state is normalized, framed, and hashed by `@tearleads/core`
 * (`keying/principal/state.rs` there). What is here carries a state across
 * and gives back what the core answered. The collections a state commits to
 * are still normalized and hashed below, in TypeScript.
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

function encodeNormalizedPrincipalStateMembers(
  normalizedMembers: ReadonlyArray<PrincipalStateMember>,
): Uint8Array {
  return TEXT_ENCODER.encode(
    JSON.stringify(
      normalizedMembers.map((member) => ({
        userId: member.userId,
      })),
    ),
  );
}

function encodeNormalizedPrincipalProjectionMembers(
  normalizedMembers: ReadonlyArray<PrincipalProjectionMember>,
): Uint8Array {
  return TEXT_ENCODER.encode(
    JSON.stringify(
      normalizedMembers.map((member) => ({
        userId: member.userId,
        role: member.role,
        identityBundleFingerprint: member.identityBundleFingerprint,
      })),
    ),
  );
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

export function normalizePrincipalStateMembers(
  members: ReadonlyArray<PrincipalStateMember>,
): PrincipalStateMember[] {
  return members
    .map((member) => ({ userId: member.userId }))
    .sort(comparePrincipalStateMembers);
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
  return members
    .map((member) => {
      if (
        typeof member.identityBundleFingerprint !== "string" ||
        !/^[a-f0-9]{64}$/u.test(member.identityBundleFingerprint)
      ) {
        throwPrincipalPolicyValidationError(
          "invalid_shape",
          "Principal projection identity bundle fingerprint must be lowercase SHA-256",
        );
      }
      return {
        userId: member.userId,
        role: member.role,
        identityBundleFingerprint: member.identityBundleFingerprint,
      };
    })
    .sort(comparePrincipalProjectionMembers);
}

export async function computePrincipalMembershipRoot(
  members: ReadonlyArray<PrincipalStateMember>,
): Promise<string> {
  const normalizedMembers = normalizePrincipalStateMembers(members);

  if (hasDuplicateNormalizedPrincipalStateMembers(normalizedMembers)) {
    throw new Error("Principal state cannot contain duplicate members");
  }

  return toFingerprint(
    encodeNormalizedPrincipalStateMembers(normalizedMembers),
  );
}

export async function computePrincipalProjectionRoot(
  members: ReadonlyArray<PrincipalProjectionMember>,
): Promise<string> {
  const normalizedMembers = normalizePrincipalProjectionMembers(members);

  if (hasDuplicateNormalizedPrincipalProjectionMembers(normalizedMembers)) {
    throw new Error(
      "Principal state projection cannot contain duplicate members",
    );
  }

  return toFingerprint(
    encodeNormalizedPrincipalProjectionMembers(normalizedMembers),
  );
}

export async function computePrincipalStatePayloadCiphertextHash(
  ciphertext: string,
): Promise<string> {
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
