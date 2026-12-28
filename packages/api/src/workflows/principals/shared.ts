import type {
  PrincipalPolicyValidationErrorCode,
  PrincipalStateExternalAuthority,
} from "@tearleads/crypto";
import { PrincipalPolicyValidationError } from "@tearleads/crypto";
import type { BillingErrorCode } from "@tearleads/validators/billing";
import type { PrincipalMemberEnvelopeRequest } from "@tearleads/validators/request";
import type {
  CarriedRekeyStageConflictErrorCode,
  CurrentPrincipalMemberEnvelopesResponse,
  PrincipalMemberEnvelopeResponse,
  PrincipalStatePayloadResponse,
  PrincipalStateResponse,
} from "@tearleads/validators/response";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  CONTAINER_MUTATION_ERROR_CODES,
  USER_KEY_EPOCH_STALE_ERROR_CODE,
} from "@tearleads/validators/response";
import type { ContainerMutationError } from "../containers/mutations/errors";
import { MemberKeysStaleError } from "./memberKeysStaleError";

const CARRIED_REKEY_STAGE_CODE_SET: ReadonlySet<string> = new Set<string>(
  Object.values(CARRIED_REKEY_STAGE_ERROR_CODES),
);

function isCarriedRekeyStageConflictCode(
  code: unknown,
): code is CarriedRekeyStageConflictErrorCode {
  return typeof code === "string" && CARRIED_REKEY_STAGE_CODE_SET.has(code);
}

export class PrincipalPolicyError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 500 | 503,
    readonly code?:
      | BillingErrorCode
      | CarriedRekeyStageConflictErrorCode
      | typeof CONTAINER_MUTATION_ERROR_CODES.stateStale
      | typeof CONTAINER_MUTATION_ERROR_CODES.carriedRekeyLimitReached
      | typeof USER_KEY_EPOCH_STALE_ERROR_CODE,
    /**
     * Present when a rematerialized rotation would strand a level above a
     * directly granted container: the descendant rekeys the batch must carry.
     */
    readonly requiredContainerIds?: readonly string[] | undefined,
    /** Whose keys are newer than those that the policy was wrapped for. */
    readonly userIds?: readonly string[] | undefined,
    /** Present when a carried-rekey stage is incomplete. */
    readonly missingContainerIds?: readonly string[] | undefined,
    /** Present when a carried-rekey stage contains stale entries. */
    readonly staleContainerIds?: readonly string[] | undefined,
  ) {
    super(message);
  }
}

/** An untrusted requested citation differs from verified stored history. */
export class PrincipalPolicyReferenceError extends PrincipalPolicyError {
  constructor() {
    super("Principal policy state is stale", 409);
  }
}

function readStringArrayField(
  body: object | undefined,
  key: string,
): readonly string[] | undefined {
  if (!body) return undefined;
  const value = Reflect.get(body, key);
  if (
    !Array.isArray(value) ||
    !value.every((entry): entry is string => typeof entry === "string")
  ) {
    return undefined;
  }
  return value;
}

/**
 * Re-wrap a container mutation failure as a policy failure without losing the
 * recovery code or the descendant rekeys a refused rotation must carry.
 */
export function principalPolicyErrorFromContainerMutation(
  error: ContainerMutationError,
): PrincipalPolicyError {
  const body = error.body;
  const code =
    body?.code === CONTAINER_MUTATION_ERROR_CODES.stateStale ||
    body?.code === CONTAINER_MUTATION_ERROR_CODES.carriedRekeyLimitReached ||
    isCarriedRekeyStageConflictCode(body?.code)
      ? body.code
      : undefined;
  return new PrincipalPolicyError(
    error.message,
    error.status,
    code,
    readStringArrayField(body, "requiredContainerIds"),
    undefined,
    readStringArrayField(body, "missingContainerIds"),
    readStringArrayField(body, "staleContainerIds"),
  );
}

function principalPolicyValidationStatus(
  code: PrincipalPolicyValidationErrorCode,
): 400 | 403 | 404 | 409 {
  switch (code) {
    case "invalid_artifact":
    case "invalid_shape":
      return 400;
    case "unauthorized_signer":
      return 403;
    case "missing_state":
      return 404;
    case "state_conflict":
      return 409;
  }
}

export function toPrincipalPolicyError(
  error: unknown,
): PrincipalPolicyError | null {
  if (!(error instanceof PrincipalPolicyValidationError)) {
    return null;
  }
  if (error instanceof MemberKeysStaleError) {
    return new PrincipalPolicyError(
      error.message,
      409,
      USER_KEY_EPOCH_STALE_ERROR_CODE,
      undefined,
      error.userIds,
    );
  }

  const message =
    error.code === "missing_state"
      ? "Principal state not found"
      : error.message;
  return new PrincipalPolicyError(
    message,
    principalPolicyValidationStatus(error.code),
  );
}

export function toPrincipalStateResponse(state: {
  principalType: "group" | "organization";
  principalId: string;
  version: number;
  prevStateHash: string | null;
  keyEpoch: number;
  encapsulationPublicKey: string;
  keyFingerprint: string;
  membershipMode: "projection";
  membershipRoot: string;
  memberEnvelopesRoot: string;
  projectionRoot: string;
  grantRoot: string;
  payloadCiphertextHash: string;
  memberCount: number;
  grantCount: number;
  externalAuthority: PrincipalStateExternalAuthority | null;
  signedAt: string;
  signerUserId: string;
  signerDeviceId: string;
  signerUserKeyFingerprint: string;
  signature: string;
  stateHash: string;
  createdAt: Date;
}): PrincipalStateResponse {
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
    signerUserId: state.signerUserId,
    signerDeviceId: state.signerDeviceId,
    signerUserKeyFingerprint: state.signerUserKeyFingerprint,
    signature: state.signature,
    stateHash: state.stateHash,
    createdAt: state.createdAt.toISOString(),
  };
}

/** Only the ciphertext travels: the state beside it signs its hash. */
export function toPrincipalStatePayloadResponse(input: {
  ciphertext: string;
}): PrincipalStatePayloadResponse {
  return { ciphertext: input.ciphertext };
}

function toPrincipalMemberEnvelopeResponse(
  envelope: Pick<
    PrincipalMemberEnvelopeRequest,
    | "userId"
    | "userDeviceStateHash"
    | "userKeyEpoch"
    | "memberKeyFingerprint"
    | "kemCipherText"
    | "wrappedKey"
  >,
): PrincipalMemberEnvelopeResponse {
  return {
    userId: envelope.userId,
    userDeviceStateHash: envelope.userDeviceStateHash,
    userKeyEpoch: envelope.userKeyEpoch,
    memberKeyFingerprint: envelope.memberKeyFingerprint,
    kemCipherText: envelope.kemCipherText,
    wrappedKey: envelope.wrappedKey,
  };
}

export function toCurrentPrincipalMemberEnvelopesResponse(input: {
  principalType: "group" | "organization";
  principalId: string;
  stateHash: string;
  epoch: number;
  envelopes: ReadonlyArray<
    Pick<
      PrincipalMemberEnvelopeRequest,
      | "userId"
      | "userDeviceStateHash"
      | "userKeyEpoch"
      | "memberKeyFingerprint"
      | "kemCipherText"
      | "wrappedKey"
    >
  >;
}): CurrentPrincipalMemberEnvelopesResponse {
  return {
    principalType: input.principalType,
    principalId: input.principalId,
    stateHash: input.stateHash,
    epoch: input.epoch,
    envelopes: input.envelopes.map(toPrincipalMemberEnvelopeResponse),
  };
}
