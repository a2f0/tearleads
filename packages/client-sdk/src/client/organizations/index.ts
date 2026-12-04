import type { NativeSubscriptionStore } from "@tearleads/validators/billing";
import type { PendingBlobDeletionsQuery } from "@tearleads/validators/operation";
import { runWithSecurityIncidentReporting } from "../../data/shared/securityIncidents";
import {
  cancelStripeSubscription,
  changeStripePlan,
  checkNativePurchaseEligibility,
  claimNativeOrganizationSubscription,
  createStripeCheckout,
  createStripeCheckoutSession,
  listLocalOrganizations,
  loadOrganizationBilling,
  loadOrganizationBillingHistory,
  loadOrganizationBillingManagementUrl,
  loadStripeCheckoutOptions,
  measureOrganizationDeviceDataUsage,
  startOrganizationTrial,
  updateOrganizationProfile,
} from "../../workflows/organizations";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import {
  createOrganizationDataUsageCoordinator,
  type OrganizationDataUsageCoordinator,
} from "./organizationDataUsage";
import {
  loadOrganizationGroupMembers,
  loadOrganizationGroupPresentationDetails,
} from "./organizationGroupPresentation";
import {
  createOrganizationMemberships,
  type OrganizationContentReconciler,
  type OrganizationMemberships,
} from "./organizationMemberships";
import type { OrganizationReadModelCoordinator } from "./organizationReadModelCoordinator";
import { createOrganizationReadModelCoordinator } from "./organizationReadModels";
import {
  setActiveRosterTwoFactorRequired,
  updateActiveRosterEntry,
} from "./organizationRosterMutations";
import type { Organizations } from "./organizationsTypes";
import {
  activeOrganizationDataRuntime,
  authenticatedOrganizationId,
  runForOrganization,
} from "./organizationWorkflowRuntime";
import { listPendingBlobDeletions } from "./pendingBlobDeletions";
import {
  type AbandonOrganizationPolicyMutationInput,
  abandonPendingOrganizationPolicyMutation,
  type DiscardUnreadableOrganizationPolicyMutationInput,
  discardUnreadableOrganizationPolicyMutation,
  readPendingOrganizationPolicyMutation,
  retryPendingOrganizationPolicyMutation,
} from "./principalMutationRecovery";
import { currentOrganizationSigningMutation } from "./principalMutationScope";
import {
  type AddOrganizationGroupUserInput,
  addUserToOrganizationGroup,
  createGroupForOrganization,
  deleteGroupForOrganization,
  type OrganizationGrantRef,
  type RemoveOrganizationGroupUserInput,
  removeUserFromOrganizationGroup,
  revokeOrganizationGrant,
} from "./principalMutations";
import { admitGroupMutation } from "./recipientAdmission";
import { createSharedOrgRotationPorts } from "./sharedGroupEpochRotationPorts";

export type {
  LocalOrganizationSummary,
  OrganizationBilling,
  OrganizationBillingHistory,
  OrganizationBillingHistoryEntry,
  OrganizationBillingManagementUrl,
  OrganizationBillingView,
  OrganizationContainerGrant,
  OrganizationContainerGrants,
  OrganizationDataUsage,
  OrganizationDeviceDataUsage,
  OrganizationDeviceDocumentUsageCategoryBreakdown,
  OrganizationDirectory,
  OrganizationDirectoryAndGroups,
  OrganizationDirectoryUser,
  OrganizationGroupContainer,
  OrganizationGroupContainers,
  OrganizationGroupDetails,
  OrganizationGroupMember,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationLeaveRequestResult,
  OrganizationMembership,
  OrganizationPolicyGrantChange,
  OrganizationPolicyGroupChange,
  OrganizationPolicyHistory,
  OrganizationPolicyHistoryEntry,
  OrganizationProfile,
  OrganizationSyncPauseResult,
  OrganizationUserDetail,
} from "../../workflows/organizations";
export {
  flushPendingPersonalOrgRotation,
  recordAndRotatePersonalOrganizationAfterDeviceRemoval,
} from "./deviceRemovalRotation";
export type {
  OrganizationContentReconciler,
  OrganizationMemberships,
} from "./organizationMemberships";
export type {
  OrganizationGroupMutationReceipt,
  OrganizationGroupMutationResult,
  Organizations,
} from "./organizationsTypes";
export type {
  AbandonOrganizationPolicyMutationInput,
  DiscardUnreadableOrganizationPolicyMutationInput,
} from "./principalMutationRecovery";
export type {
  AddOrganizationGroupUserInput,
  OrganizationGrantRef,
  RemoveOrganizationGroupUserInput,
} from "./principalMutations";

export function createOrganizations(
  runtime: InternalRuntime,
  openReconciler: () => OrganizationContentReconciler,
): Organizations {
  return new OrganizationsService(runtime, openReconciler);
}

class OrganizationsService implements Organizations {
  readonly memberships: OrganizationMemberships;
  private readonly dataUsageCoordinator: OrganizationDataUsageCoordinator;
  private readonly readModelCoordinator: OrganizationReadModelCoordinator;

  constructor(
    private readonly runtimeService: InternalRuntime,
    openReconciler: () => OrganizationContentReconciler,
  ) {
    this.dataUsageCoordinator = createOrganizationDataUsageCoordinator(
      this.runtimeService,
    );
    const rotationPorts = createSharedOrgRotationPorts(
      this.runtimeService,
      () => this.readModelCoordinator,
    );
    this.readModelCoordinator = createOrganizationReadModelCoordinator(
      this.runtimeService,
      { onAdminFeedReconciled: rotationPorts.onAdminFeedReconciled },
    );
    this.memberships = createOrganizationMemberships(
      this.runtimeService,
      openReconciler,
      rotationPorts.onMembershipsRefreshed,
    );
  }

  listPendingBlobDeletions(
    organizationId: string,
    query?: PendingBlobDeletionsQuery,
  ) {
    return listPendingBlobDeletions(this.runtimeService, organizationId, query);
  }

  async addUserToGroup(input: AddOrganizationGroupUserInput) {
    const mutation = await admitGroupMutation(
      this.runtimeService,
      input.targetUserId,
    );
    return addUserToOrganizationGroup({
      ...input,
      readModelCoordinator: this.readModelCoordinator,
      ...mutation,
    });
  }

  readPendingPolicyMutation(organizationId: string) {
    return readPendingOrganizationPolicyMutation(
      this.runtimeService,
      organizationId,
    );
  }

  discardUnreadablePolicyMutation(
    input: DiscardUnreadableOrganizationPolicyMutationInput,
  ) {
    return discardUnreadableOrganizationPolicyMutation(
      this.runtimeService,
      input,
    );
  }

  retryPendingPolicyMutation(organizationId: string) {
    return retryPendingOrganizationPolicyMutation(
      this.runtimeService,
      organizationId,
    );
  }

  abandonPendingPolicyMutation(input: AbandonOrganizationPolicyMutationInput) {
    return abandonPendingOrganizationPolicyMutation(this.runtimeService, input);
  }

  createGroup(name: string) {
    return createGroupForOrganization({
      name,
      readModelCoordinator: this.readModelCoordinator,
      ...currentOrganizationSigningMutation(this.runtimeService),
    });
  }

  deleteGroup(groupId: string) {
    return deleteGroupForOrganization({
      groupId,
      ...currentOrganizationSigningMutation(this.runtimeService),
    });
  }

  loadBilling() {
    return runForOrganization(this.runtimeService, loadOrganizationBilling);
  }

  loadBillingForOrganization(organizationId: string) {
    // Gated on an authenticated session rather than on the target being the
    // active org. The server still enforces membership, so an org the caller
    // cannot reach resolves to `null`.
    return runForOrganization(
      this.runtimeService,
      loadOrganizationBilling,
      organizationId,
    );
  }

  loadBillingHistory(organizationId?: string) {
    return runForOrganization(
      this.runtimeService,
      loadOrganizationBillingHistory,
      organizationId,
    );
  }

  loadBillingManagementUrl(organizationId?: string) {
    return runForOrganization(
      this.runtimeService,
      loadOrganizationBillingManagementUrl,
      organizationId,
    );
  }

  loadStripeCheckoutOptions(organizationId?: string) {
    return runForOrganization(
      this.runtimeService,
      loadStripeCheckoutOptions,
      organizationId,
    );
  }

  createStripeCheckout(priceId: string, organizationId?: string) {
    return runForOrganization(
      this.runtimeService,
      (input) => createStripeCheckout({ ...input, priceId }),
      organizationId,
    );
  }

  createStripeCheckoutSession(
    priceId: string,
    returnUrl: string,
    organizationId?: string,
  ) {
    return runForOrganization(
      this.runtimeService,
      (input) => createStripeCheckoutSession({ ...input, priceId, returnUrl }),
      organizationId,
    );
  }

  cancelStripeSubscription(organizationId?: string) {
    return runForOrganization(
      this.runtimeService,
      cancelStripeSubscription,
      organizationId,
    );
  }

  changeStripePlan(
    priceId: string,
    currentSeatCount: number,
    organizationId?: string,
  ) {
    return runForOrganization(
      this.runtimeService,
      (input) => changeStripePlan({ ...input, currentSeatCount, priceId }),
      organizationId,
    );
  }

  claimNativeSubscription(
    organizationId: string,
    store: NativeSubscriptionStore,
  ) {
    return runForOrganization(
      this.runtimeService,
      (input) => claimNativeOrganizationSubscription({ ...input, store }),
      organizationId,
    );
  }

  checkNativePurchaseEligibility(
    organizationId: string,
    store: NativeSubscriptionStore,
  ) {
    return runForOrganization(
      this.runtimeService,
      (input) => checkNativePurchaseEligibility({ ...input, store }),
      organizationId,
    );
  }

  loadDataUsage() {
    return this.dataUsageCoordinator.reconcile();
  }

  loadLocalDataUsage() {
    return this.dataUsageCoordinator.loadLocal();
  }

  loadDeviceDataUsage() {
    const active = activeOrganizationDataRuntime(this.runtimeService);
    if (!active) {
      return Promise.resolve(null);
    }
    return measureOrganizationDeviceDataUsage({
      execSql: active.runtime.infra.execSql,
      organizationId: active.organizationId,
    });
  }

  loadAppliedReadModelCursor(hintPosition?: bigint) {
    return this.readModelCoordinator.loadAppliedCursor(hintPosition);
  }

  loadDirectoryAndGroups() {
    const runtime = this.runtimeService.workflowInput();
    return runWithSecurityIncidentReporting(
      runtime.util.reportSecurityIncident,
      {
        objectId: runtime.auth.organizationId,
        objectKind: "principal",
        operation: "organization.read_model.reconcile",
        organizationId: runtime.auth.organizationId,
      },
      () => this.readModelCoordinator.reconcile(),
    );
  }

  loadDirectoryAndGroupsAfterMutation() {
    const runtime = this.runtimeService.workflowInput();
    return runWithSecurityIncidentReporting(
      runtime.util.reportSecurityIncident,
      {
        objectId: runtime.auth.organizationId,
        objectKind: "principal",
        operation: "organization.read_model.reconcile_after_mutation",
        organizationId: runtime.auth.organizationId,
      },
      () => this.readModelCoordinator.reconcileAfterMutation(),
    );
  }

  loadLocalDirectoryAndGroups() {
    return this.readModelCoordinator.loadLocal();
  }

  loadGroupMembers(
    groupId: string,
    options?: { readonly reconcile?: boolean | undefined },
  ) {
    return loadOrganizationGroupMembers({
      groupId,
      readModelCoordinator: this.readModelCoordinator,
      reconcile: options?.reconcile,
      runtime: this.runtimeService.workflowInput(),
    });
  }

  loadGroupPresentationDetails(groupId: string, beforeVersion?: number) {
    const runtime = this.runtimeService.workflowInput();
    return runWithSecurityIncidentReporting(
      runtime.util.reportSecurityIncident,
      {
        objectId: groupId,
        objectKind: "principal",
        operation: "group.presentation.load",
        organizationId: runtime.auth.organizationId,
      },
      () =>
        loadOrganizationGroupPresentationDetails({
          groupId,
          beforeVersion,
          readModelCoordinator: this.readModelCoordinator,
          runtime,
        }),
    );
  }

  loadGrants() {
    return this.readModelCoordinator.loadLocalGrants();
  }

  loadGroupContainers(groupId: string) {
    return this.readModelCoordinator.loadLocalGroupContainers(groupId);
  }

  listLocalOrganizations() {
    const runtime = this.runtimeService.workflowInput();
    if (runtime.infra.dbStatus !== "ready") {
      return Promise.resolve([]);
    }

    return listLocalOrganizations({ execSql: runtime.infra.execSql });
  }

  loadPolicyHistory(beforeVersion?: number) {
    const runtime = this.runtimeService.workflowInput();
    return runWithSecurityIncidentReporting(
      runtime.util.reportSecurityIncident,
      {
        objectId: runtime.auth.organizationId,
        objectKind: "principal",
        operation: "organization.policy_history.load",
        organizationId: runtime.auth.organizationId,
      },
      () =>
        this.readModelCoordinator.loadOrganizationPolicyHistory(
          undefined,
          beforeVersion,
        ),
    );
  }

  loadUserDetail(userId: string) {
    return this.readModelCoordinator.loadLocalUserDetail(userId);
  }

  updateRosterEntry(userId: string, profileDocumentId: string | null) {
    return updateActiveRosterEntry(
      this.runtimeService,
      userId,
      profileDocumentId,
    );
  }

  setRosterTwoFactorRequired(userId: string, required: boolean) {
    return setActiveRosterTwoFactorRequired(
      this.runtimeService,
      userId,
      required,
    );
  }

  updateProfile(profileDocumentId: string | null) {
    const runtime = this.runtimeService.workflowInput();
    const organizationId = authenticatedOrganizationId(runtime);
    if (!organizationId) {
      return Promise.resolve(null);
    }

    return updateOrganizationProfile({
      apiClient: runtime.apiClient,
      organizationId,
      profileDocumentId,
    });
  }

  async removeUserFromGroup(input: RemoveOrganizationGroupUserInput) {
    return removeUserFromOrganizationGroup({
      ...input,
      readModelCoordinator: this.readModelCoordinator,
      ...currentOrganizationSigningMutation(this.runtimeService),
    });
  }

  async revokeGrant(grant: OrganizationGrantRef) {
    return revokeOrganizationGrant({
      ...grant,
      readModelCoordinator: this.readModelCoordinator,
      ...currentOrganizationSigningMutation(this.runtimeService),
    });
  }

  startTrial(organizationId?: string) {
    return runForOrganization(
      this.runtimeService,
      startOrganizationTrial,
      organizationId,
    );
  }
}
