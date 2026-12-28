import type {
  OrganizationContainerGrantResponse,
  OrganizationContainerGrantsResponse,
  OrganizationDataUsageResponse,
  OrganizationDirectoryResponse,
  OrganizationDirectoryUserResponse,
  OrganizationDocumentUsageCategory,
  OrganizationGroupContainerResponse,
  OrganizationGroupContainersResponse,
  OrganizationGroupSummaryResponse,
  OrganizationMembershipResponse,
  OrganizationProfileResponse,
  OrganizationReadModelGroupMemberResponse,
  OrganizationUserDetailResponse,
} from "@tearleads/validators/response";

export type {
  OrganizationGroupPolicyHistory,
  OrganizationPolicyGroupChange,
  OrganizationPolicyGroupDetailsStatus,
  OrganizationPolicyHistory,
  OrganizationPolicyHistoryEntry,
} from "../policyHistory/policyHistoryTypes";

export type OrganizationDirectory = OrganizationDirectoryResponse;
export type OrganizationDirectoryUser = OrganizationDirectoryUserResponse;
export type OrganizationProfile = OrganizationProfileResponse;
export type OrganizationDataUsage = OrganizationDataUsageResponse;
export type OrganizationMembership = OrganizationMembershipResponse;

export type OrganizationGroupContainer = OrganizationGroupContainerResponse & {
  readonly containerDisplayName: string | null;
};

export type OrganizationContainerGrant = OrganizationContainerGrantResponse & {
  readonly groupName: string | null;
  readonly containerDisplayName: string | null;
};

export interface OrganizationGroupContainers
  extends Omit<OrganizationGroupContainersResponse, "containers"> {
  readonly containers: OrganizationGroupContainer[];
}

export interface OrganizationContainerGrants
  extends Omit<OrganizationContainerGrantsResponse, "grants"> {
  readonly grants: OrganizationContainerGrant[];
}

export interface OrganizationUserDetail
  extends Omit<OrganizationUserDetailResponse, "grants" | "groups"> {
  readonly groups: OrganizationGroupSummary[];
  readonly grants: {
    readonly directGrants: OrganizationContainerGrant[];
    readonly groupGrants: OrganizationContainerGrant[];
  };
}

export type OrganizationGroupMember = OrganizationReadModelGroupMemberResponse;

export interface OrganizationGroupMembers {
  readonly groupId: string;
  readonly members: OrganizationGroupMember[];
  readonly organizationId: string;
}

export type OrganizationGroupSummary = OrganizationGroupSummaryResponse & {
  readonly name: string;
  readonly nameUnreadable: boolean;
};

export interface OrganizationDirectoryAndGroups {
  readonly directory: OrganizationDirectory;
  readonly groups: ReadonlyArray<OrganizationGroupSummary>;
  readonly memberGroupId: string;
  readonly readModelCursor: string;
}

export interface OrganizationDeviceDocumentUsageCategoryBreakdown {
  readonly byteLength: number;
  readonly category: OrganizationDocumentUsageCategory;
  readonly documentCount: number;
}

export interface OrganizationDeviceDataUsage {
  readonly organizationId: string;
  readonly documents: {
    readonly breakdown: ReadonlyArray<OrganizationDeviceDocumentUsageCategoryBreakdown>;
    readonly byteLength: number;
    readonly documentCount: number;
  };
  readonly blobs: {
    readonly blobCount: number;
    readonly byteLength: number;
  };
  readonly totalByteLength: number;
}

export interface LocalOrganizationSummary {
  name: string | null;
  organizationId: string;
  rootContainerId: string | null;
}

export type OrganizationSyncPauseResult =
  | { readonly status: "updated"; readonly membership: OrganizationMembership }
  | {
      readonly status: "failed";
      readonly httpStatus: number | null;
      readonly message: string;
    };

export type OrganizationLeaveRequestResult =
  | { readonly status: "updated"; readonly membership: OrganizationMembership }
  | {
      readonly status: "failed";
      readonly httpStatus: number | null;
      readonly message: string;
    };
