import type { ContainerGrantSubjectType } from "@tearleads/crypto";
import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import type { PendingBlobDeletionsQuery } from "@tearleads/validators/operation";
import type {
  ContainerMutationResponse,
  PendingBlobDeletionsResponse,
  PrincipalPolicyMutationResponse,
  StripeCancelResponse,
  StripeCheckoutSessionResponse,
  StripePlanChange,
} from "@tearleads/validators/response";
import type { AuthoredPrincipalMutation } from "../../data/principals/principalMutationJournalShape";
import type {
  OrganizationBilling,
  OrganizationBillingHistory,
  OrganizationBillingManagementUrl,
  OrganizationNativePurchaseEligibility,
  StripeCheckoutIntent,
  StripeCheckoutOptions,
} from "../../workflows/organizations/billing";
import type {
  LocalOrganizationSummary,
  OrganizationContainerGrants,
  OrganizationDataUsage,
  OrganizationDeviceDataUsage,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
  OrganizationGroupContainers,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationPolicyHistory,
  OrganizationProfile,
  OrganizationSyncPauseResult,
  OrganizationUserDetail,
} from "../../workflows/organizations/readModel/types";
import type { RootRequestOutcome } from "../../workflows/root";

export interface OrganizationGrantRef {
  containerId: string;
  subjectId: string;
  subjectType: ContainerGrantSubjectType;
}

export interface OrganizationGroupUserMutationInput {
  groupId: string;
  expectedGroupName: string;
}

export interface AddOrganizationGroupUserInput
  extends OrganizationGroupUserMutationInput {
  targetUserId: string;
}

export interface RemoveOrganizationGroupUserInput
  extends OrganizationGroupUserMutationInput {
  removedUserId: string;
}

export interface AbandonOrganizationPolicyMutationInput {
  readonly organizationId: string;
  readonly mutation: AuthoredPrincipalMutation;
  readonly acknowledgeUnknownOutcome: true;
}

export interface DiscardUnreadableOrganizationPolicyMutationInput {
  readonly organizationId: string;
  readonly recordId: string;
  readonly acknowledgeUnknownOutcome: true;
}

export interface OrganizationMemberships {
  refresh(options?: {
    readonly currentRevision?: string | undefined;
  }): Promise<OrganizationMembership[] | null>;
  appliedRevision(): string | undefined;
  setSyncPaused(
    organizationId: string,
    paused: boolean,
  ): Promise<OrganizationSyncPauseResult>;
  setLeaveRequested(
    organizationId: string,
    requested: boolean,
  ): Promise<OrganizationLeaveRequestResult>;
  loadPausedOrganizationIds(): Promise<ReadonlySet<string>>;
  subscribeToSyncPauses(listener: () => void): () => void;
  subscribeToMemberships(
    listener: (memberships: ReadonlyArray<OrganizationMembership>) => void,
  ): () => void;
}

export type OrganizationGroupMutationReceipt = PrincipalPolicyMutationResponse;

export interface OrganizationGroupMutationResult {
  readonly directoryAndGroups:
    | OrganizationDirectoryAndGroups
    | null
    | undefined;
  /** What the server has stored, or `null` if there was nothing left to change. */
  readonly receipt: OrganizationGroupMutationReceipt | null;
}

export interface OrganizationGroupDeleteResult {
  readonly deleted: true;
  readonly groupId: string;
  readonly organizationId: string;
  /** What the server has stored, or `null` if the group was gone already. */
  readonly organizationPolicy: PrincipalPolicyMutationResponse | null;
}

export interface Organizations {
  listPendingBlobDeletions(
    organizationId: string,
    query?: PendingBlobDeletionsQuery,
  ): Promise<RootRequestOutcome<PendingBlobDeletionsResponse>>;
  listAccessiblePendingBlobDeletions(
    organizationId: string,
    query?: PendingBlobDeletionsQuery,
  ): Promise<RootRequestOutcome<PendingBlobDeletionsResponse>>;
  discardUnreadablePolicyMutation: (
    input: DiscardUnreadableOrganizationPolicyMutationInput,
  ) => Promise<boolean>;
  readPendingPolicyMutation: (
    organizationId: string,
  ) => Promise<AuthoredPrincipalMutation | null>;
  retryPendingPolicyMutation: (organizationId: string) => Promise<void>;
  abandonPendingPolicyMutation: (
    input: AbandonOrganizationPolicyMutationInput,
  ) => Promise<boolean>;
  addUserToGroup: (
    input: AddOrganizationGroupUserInput,
  ) => Promise<OrganizationGroupMutationResult>;
  createGroup: (
    name: string,
  ) => Promise<
    OrganizationGroupSummary &
      Pick<OrganizationGroupMutationResult, "directoryAndGroups">
  >;
  deleteGroup: (groupId: string) => Promise<OrganizationGroupDeleteResult>;
  loadBilling: () => Promise<OrganizationBilling | null>;
  loadBillingForOrganization: (
    organizationId: string,
  ) => Promise<OrganizationBilling | null>;
  loadBillingHistory: (
    organizationId?: string,
  ) => Promise<OrganizationBillingHistory | null>;
  loadBillingManagementUrl: (
    organizationId?: string,
  ) => Promise<OrganizationBillingManagementUrl | null>;
  loadStripeCheckoutOptions: (
    organizationId?: string,
  ) => Promise<StripeCheckoutOptions | null>;
  createStripeCheckout: (
    priceId: string,
    organizationId?: string,
  ) => Promise<StripeCheckoutIntent | null>;
  createStripeCheckoutSession: (
    priceId: string,
    returnUrl: string,
    organizationId?: string,
  ) => Promise<StripeCheckoutSessionResponse | null>;
  cancelStripeSubscription: (
    organizationId?: string,
  ) => Promise<StripeCancelResponse | null>;
  changeStripePlan: (
    priceId: string,
    currentSeatCount: number,
    organizationId?: string,
  ) => Promise<StripePlanChange | null>;
  claimNativeSubscription: (
    organizationId: string,
    store: NativeSubscriptionStore,
  ) => Promise<OrganizationBilling | null>;
  checkNativePurchaseEligibility: (
    organizationId: string,
    store: NativeSubscriptionStore,
  ) => Promise<OrganizationNativePurchaseEligibility | null>;
  loadDataUsage: () => Promise<OrganizationDataUsage | null>;
  loadLocalDataUsage: () => Promise<OrganizationDataUsage | null>;
  loadDeviceDataUsage: () => Promise<OrganizationDeviceDataUsage | null>;
  loadAppliedReadModelCursor: (
    hintPosition?: bigint | undefined,
  ) => Promise<string | null>;
  loadDirectoryAndGroups: () => Promise<
    OrganizationDirectoryAndGroups | null | undefined
  >;
  loadDirectoryAndGroupsAfterMutation: () => Promise<
    OrganizationDirectoryAndGroups | null | undefined
  >;
  loadLocalDirectoryAndGroups: () => Promise<OrganizationDirectoryAndGroups | null>;
  loadGroupMembers: (
    groupId: string,
    options?: { readonly reconcile?: boolean | undefined },
  ) => Promise<OrganizationGroupMembers | null>;
  loadGroupPresentationDetails(
    groupId: string,
    beforeVersion?: number,
  ): Promise<{
    readonly members: OrganizationGroupMembers | null;
    readonly policyHistory: OrganizationGroupPolicyHistory | null;
    /** Why the newest page failed to load. An older page rejects instead. */
    readonly policyHistoryError?: string | undefined;
  }>;
  loadGroupContainers: (
    groupId: string,
  ) => Promise<OrganizationGroupContainers | null>;
  loadGrants: () => Promise<OrganizationContainerGrants | null>;
  listLocalOrganizations: () => Promise<LocalOrganizationSummary[]>;
  readonly memberships: OrganizationMemberships;
  loadPolicyHistory: (
    beforeVersion?: number,
  ) => Promise<OrganizationPolicyHistory | null>;
  loadLocalPolicyHistory: (
    beforeVersion?: number,
  ) => Promise<OrganizationPolicyHistory | null>;
  loadUserDetail: (userId: string) => Promise<OrganizationUserDetail | null>;
  updateRosterEntry: (
    userId: string,
    profileDocumentId: string | null,
  ) => Promise<OrganizationDirectoryUser | null>;
  setRosterTwoFactorRequired: (
    userId: string,
    required: boolean,
  ) => Promise<OrganizationDirectoryUser | null>;
  updateProfile: (
    profileDocumentId: string | null,
  ) => Promise<OrganizationProfile | null>;
  removeUserFromGroup: (
    input: RemoveOrganizationGroupUserInput,
  ) => Promise<OrganizationGroupMutationResult>;
  /** Resolves to null if the user or group had no access to the folder any more. */
  revokeGrant: (
    grant: OrganizationGrantRef,
  ) => Promise<
    ContainerMutationResponse | OrganizationGroupMutationReceipt | null
  >;
  startTrial: (organizationId?: string) => Promise<OrganizationBilling | null>;
}
