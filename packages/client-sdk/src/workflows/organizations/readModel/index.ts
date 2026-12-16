import type { RequestResult } from "@tearleads/api-client";
import type {
  UpdateOrganizationProfileRequest,
  UpdateOrganizationRosterEntryRequest,
} from "@tearleads/validators/request";
import type {
  OrganizationDirectoryUserResponse,
  OrganizationProfileResponse,
} from "@tearleads/validators/response";
import type {
  OrganizationDirectoryUser,
  OrganizationGroupSummary,
} from "./types";

export {
  buildOrganizationGroupPolicyHistory,
  buildOrganizationPolicyHistory,
} from "../policyHistory/policyHistoryReadModel";
export type { OrganizationDirectoryUser, OrganizationGroupSummary };

interface OrganizationReadApi {
  readonly updateOrganizationRosterTwoFactorResult: (
    organizationId: string,
    userId: string,
    input: { readonly required: boolean },
  ) => Promise<RequestResult<OrganizationDirectoryUserResponse>>;
  readonly updateOrganizationRosterEntry: (
    organizationId: string,
    userId: string,
    input: UpdateOrganizationRosterEntryRequest,
  ) => Promise<OrganizationDirectoryUserResponse | null>;
  readonly updateOrganizationProfile: (
    organizationId: string,
    input: UpdateOrganizationProfileRequest,
  ) => Promise<OrganizationProfileResponse | null>;
}

export async function updateOrganizationRosterEntry(input: {
  readonly apiClient: Pick<
    OrganizationReadApi,
    "updateOrganizationRosterEntry"
  >;
  readonly organizationId: string;
  readonly profileDocumentId: string | null;
  readonly userId: string;
}): Promise<OrganizationDirectoryUser | null> {
  return input.apiClient.updateOrganizationRosterEntry(
    input.organizationId,
    input.userId,
    { profileDocumentId: input.profileDocumentId },
  );
}

export async function updateOrganizationProfile(input: {
  readonly apiClient: Pick<OrganizationReadApi, "updateOrganizationProfile">;
  readonly organizationId: string;
  readonly profileDocumentId: string | null;
}): Promise<OrganizationProfileResponse | null> {
  return input.apiClient.updateOrganizationProfile(input.organizationId, {
    profileDocumentId: input.profileDocumentId,
  });
}
