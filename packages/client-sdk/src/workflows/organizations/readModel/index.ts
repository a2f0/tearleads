import type { RequestResult } from "@tearleads/api-client";
import type {
  UpdateOrganizationProfileRequest,
  UpdateOrganizationRosterEntryRequest,
} from "@tearleads/validators/request";
import type {
  OrganizationDirectoryUserResponse,
  OrganizationProfileResponse,
} from "@tearleads/validators/response";
import type { OrganizationGroupPolicyHistory } from "../policyHistory/policyHistoryReadModel";
import type {
  OrganizationContainerGrant,
  OrganizationContainerGrants,
  OrganizationDirectory,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
  OrganizationGroupContainer,
  OrganizationGroupContainers,
  OrganizationGroupMember,
  OrganizationGroupMembers,
  OrganizationGroupSummary,
  OrganizationProfile,
  OrganizationUserDetail,
} from "./types";

export type {
  OrganizationGroupPolicyHistory,
  OrganizationGroupPolicyHistoryEntry,
  OrganizationPolicyGrantChange,
  OrganizationPolicyGroupChange,
  OrganizationPolicyHistory,
  OrganizationPolicyHistoryEntry,
  OrganizationPrincipalMemberChange,
  OrganizationPrincipalMemberChangeType,
  OrganizationPrincipalPolicyHistory,
  OrganizationPrincipalPolicyHistoryEntry,
} from "../policyHistory/policyHistoryReadModel";
export {
  buildOrganizationGroupPolicyHistory,
  buildOrganizationPolicyHistory,
} from "../policyHistory/policyHistoryReadModel";
export type {
  OrganizationContainerGrant,
  OrganizationContainerGrants,
  OrganizationDirectory,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
  OrganizationGroupContainer,
  OrganizationGroupContainers,
  OrganizationGroupMember,
  OrganizationGroupMembers,
  OrganizationGroupSummary,
  OrganizationProfile,
  OrganizationUserDetail,
};

export interface OrganizationGroupDetails {
  readonly members: OrganizationGroupMembers | null;
  readonly containers: OrganizationGroupContainers | null;
  readonly policyHistory: OrganizationGroupPolicyHistory | null;
}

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

/** Null when the server refused, as for any other roster update. */
export async function setOrganizationRosterTwoFactorRequired(input: {
  readonly apiClient: Pick<
    OrganizationReadApi,
    "updateOrganizationRosterTwoFactorResult"
  >;
  readonly organizationId: string;
  readonly required: boolean;
  readonly userId: string;
}): Promise<OrganizationDirectoryUser | null> {
  const result = await input.apiClient.updateOrganizationRosterTwoFactorResult(
    input.organizationId,
    input.userId,
    { required: input.required },
  );
  return result.ok ? result.data : null;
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
