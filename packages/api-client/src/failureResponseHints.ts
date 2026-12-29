import type { HttpOperation } from "@tearleads/validators/operation";
import {
  ACCOUNT_DELETE_ERROR_CODES,
  CARRIED_REKEY_STAGE_ERROR_CODES,
  CarriedRekeyStageConflictErrorResponseSchema,
  CommitOrganizationGroupPolicyConflictResponseSchema,
  ContainerMutationFailureResponseSchema,
  ContainerRotationFailureResponseSchema,
  DeleteAccountErrorResponseSchema,
  DocumentSyncErrorResponseSchema,
  isDeleteAccountErrorResponse,
  isDocumentPeerRebaseErrorCode,
  isDocumentSyncErrorResponse,
  isDocumentSyncStateStaleErrorResponse,
  isPrincipalPolicyStaleErrorResponse,
} from "@tearleads/validators/response";
import { MAX_STAGED_CARRIED_REKEYS } from "@tearleads/validators/util";
import type { RequestFailureHints } from "./types";

export type { RequestFailureHints };

type FailureResponseSchema = NonNullable<
  HttpOperation["failureResponses"]
>[number];

// Container mutations and document sync with inline container rekeys can
// carry advisory heads whose signed evidence can be recovered in pages.
export function stalePrincipalHeadsField(
  value: object,
  schema?: FailureResponseSchema,
) {
  return (schema === ContainerMutationFailureResponseSchema ||
    schema === ContainerRotationFailureResponseSchema) &&
    isPrincipalPolicyStaleErrorResponse(value)
    ? { stalePrincipalHeads: value.principalHeads }
    : schema === DocumentSyncErrorResponseSchema &&
        isDocumentSyncStateStaleErrorResponse(value) &&
        value.principalHeads !== undefined
      ? { stalePrincipalHeads: value.principalHeads }
      : {};
}

// A sync that extends another user's or sibling device's peer, or depends on
// an op nobody committed, names each refused peer and the frontier committed
// on it, so the client can move its unsent ops off it.
export function peerFrontiersField(
  value: object,
  schema?: FailureResponseSchema,
) {
  return schema === DocumentSyncErrorResponseSchema &&
    isDocumentSyncErrorResponse(value) &&
    isDocumentPeerRebaseErrorCode(value.code) &&
    value.peerFrontiers !== undefined
    ? { peerFrontiers: value.peerFrontiers }
    : {};
}

// A container create refused because its organization already holds the
// system slot. Final for that create; the client folds its copy instead.
export function systemSlotTakenField(
  value: object,
  schema?: FailureResponseSchema,
) {
  return schema === ContainerMutationFailureResponseSchema &&
    Reflect.get(value, "systemSlotTaken") === true
    ? { systemSlotTaken: true as const }
    : {};
}

// Account deletion refused because the caller is sole admin of shared orgs.
export function blockingOrganizationIdsField(
  value: object,
  schema?: FailureResponseSchema,
) {
  return schema === DeleteAccountErrorResponseSchema &&
    isDeleteAccountErrorResponse(value) &&
    value.code === ACCOUNT_DELETE_ERROR_CODES.soleAdminSharedOrganization &&
    value.organizationIds !== undefined
    ? { blockingOrganizationIds: value.organizationIds }
    : {};
}

function validStageContainerIdList(
  value: unknown,
): readonly string[] | undefined {
  if (
    !Array.isArray(value) ||
    value.length > MAX_STAGED_CARRIED_REKEYS ||
    !value.every(
      (containerId: unknown): containerId is string =>
        typeof containerId === "string" && containerId.length > 0,
    )
  ) {
    return undefined;
  }
  return value;
}

function supportsCarriedRekeyStageConflict(
  schema?: FailureResponseSchema,
): boolean {
  return (
    schema === CarriedRekeyStageConflictErrorResponseSchema ||
    schema === ContainerRotationFailureResponseSchema ||
    schema === CommitOrganizationGroupPolicyConflictResponseSchema
  );
}

/**
 * Extracts `missingContainerIds` and `staleContainerIds` from coded
 * carried-rekey stage 409 conflicts on stage and committing routes.
 */
export function carriedRekeyStageHintsField(
  value: object,
  schema: FailureResponseSchema | undefined,
  code: string | null,
) {
  if (!supportsCarriedRekeyStageConflict(schema)) {
    return {};
  }
  const missingContainerIds =
    code === CARRIED_REKEY_STAGE_ERROR_CODES.incomplete &&
    "missingContainerIds" in value
      ? validStageContainerIdList(value.missingContainerIds)
      : undefined;
  const staleContainerIds =
    code === CARRIED_REKEY_STAGE_ERROR_CODES.stale &&
    "staleContainerIds" in value
      ? validStageContainerIdList(value.staleContainerIds)
      : undefined;
  return {
    ...(missingContainerIds ? { missingContainerIds } : {}),
    ...(staleContainerIds ? { staleContainerIds } : {}),
  };
}

/** A failure's recovery hints, each set only when its body carried it. */
export function requestFailureHints(
  input: RequestFailureHints,
): RequestFailureHints {
  return {
    ...(input.blockingOrganizationIds
      ? { blockingOrganizationIds: input.blockingOrganizationIds }
      : {}),
    ...(input.missingContainerIds
      ? { missingContainerIds: input.missingContainerIds }
      : {}),
    ...(input.staleContainerIds
      ? { staleContainerIds: input.staleContainerIds }
      : {}),
    ...(input.stalePrincipalHeads
      ? { stalePrincipalHeads: input.stalePrincipalHeads }
      : {}),
    ...(input.requiredContainerIds
      ? { requiredContainerIds: input.requiredContainerIds }
      : {}),
    ...(input.peerFrontiers ? { peerFrontiers: input.peerFrontiers } : {}),
    ...(input.systemSlotTaken ? { systemSlotTaken: true } : {}),
  };
}
