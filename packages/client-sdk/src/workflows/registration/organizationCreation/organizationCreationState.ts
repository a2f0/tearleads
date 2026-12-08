import type { RequestResult } from "@tearleads/api-client";
import { CoreOrganizationCreationStatus } from "@tearleads/core";
import type { CreateOrganizationRequest } from "@tearleads/validators/request";
import type { CreateOrganizationResponse } from "@tearleads/validators/response";
import { getRustSubsystemsClient } from "../../../data/shared/rustClient";

export type OrganizationCreationState = {
  readonly request: CreateOrganizationRequest;
} & (
  | { readonly status: "pending" }
  | { readonly status: "refused" }
  | { readonly status: "stale_user_key_epoch" }
  | {
      readonly status: "received";
      readonly response: CreateOrganizationResponse;
    }
);

type OrganizationCreationEvent = {
  readonly type: "result";
  readonly request: CreateOrganizationRequest;
  readonly result: RequestResult<CreateOrganizationResponse> | null;
};

function toProtoStatus(
  state: OrganizationCreationState,
): CoreOrganizationCreationStatus {
  switch (state.status) {
    case "pending":
      return CoreOrganizationCreationStatus.PENDING;
    case "refused":
      return CoreOrganizationCreationStatus.REFUSED;
    case "stale_user_key_epoch":
      return CoreOrganizationCreationStatus.STALE_USER_KEY_EPOCH;
    case "received":
      return CoreOrganizationCreationStatus.RECEIVED;
  }
}

/** Pending persists across failures; received still needs local acknowledgement (`tearleads-client`). */
export function transitionOrganizationCreation(
  state: OrganizationCreationState,
  event: OrganizationCreationEvent,
): OrganizationCreationState {
  const { result } = event;
  const isHttp = result !== null && !result.ok && result.kind === "http";
  const response = getRustSubsystemsClient().transitionOrganizationCreation({
    errorCode: isHttp ? (result.code ?? "") : "",
    hasResult: result !== null,
    httpStatus: isHttp ? (result.status ?? 0) : 0,
    nativeSubscriptionRestore: Boolean(state.request.nativeSubscriptionRestore),
    replacesOrganization: Boolean(state.request.replacesOrganizationId),
    resultIsHttp: isHttp,
    resultOk: Boolean(result?.ok),
    sameRequest: state.request === event.request,
    status: toProtoStatus(state),
  });
  if (!response.changed) return state;
  switch (response.status) {
    case CoreOrganizationCreationStatus.RECEIVED:
      if (!result?.ok) {
        throw new Error(
          "@tearleads/core returned RECEIVED without an ok response",
        );
      }
      return {
        request: state.request,
        response: result.data,
        status: "received",
      };
    case CoreOrganizationCreationStatus.STALE_USER_KEY_EPOCH:
      return { request: state.request, status: "stale_user_key_epoch" };
    case CoreOrganizationCreationStatus.REFUSED:
      return { request: state.request, status: "refused" };
    case CoreOrganizationCreationStatus.PENDING:
      return { request: state.request, status: "pending" };
    default:
      throw new Error(
        `@tearleads/core returned unexpected OrganizationCreationStatus: ${String(response.status)}`,
      );
  }
}
