import type { OrganizationBillingStatus } from "@tearleads/validators/response";

export const ORG_MANAGER_LABELS = {
  add: "Add",
  addUser: "Add user",
  signInDescription:
    "Log in with this device's identity to manage your organizations, groups, and billing.",
  signInTitle: "Log in to manage organizations",
  access: "Access",
  accessAdmin: "Admin",
  accessRead: "Read",
  accessWrite: "Write",
  action: "Action",
  active: "Active",
  back: "Back",
  billing: "Billing",
  billingActivationPending:
    "Billing updates can take a moment after purchase — refresh to check.",
  billingActivationUnconfirmed:
    "We couldn't confirm the billing update yet. Refresh to check or choose another plan.",
  billingActive: "Active subscription",
  billingAdminOnly: "Only an organization admin can manage billing.",
  billingCancelFailed: "Could not cancel the subscription. Try again.",
  billingCancelScheduled:
    "Cancellation scheduled — sync stays active until the period ends.",
  billingCancelScheduledOn: (date: string) =>
    `Cancellation scheduled — sync stays active until ${date}.`,
  billingCancelSubscription: "Cancel subscription",
  billingCancelSubscriptionConfirm: "Yes, cancel at period end",
  billingCancelSubscriptionHint:
    "Sync stays active until the end of the period you've paid for.",
  billingCancelSubscriptionKeep: "Keep subscription",
  billingCancelling: "Cancelling…",
  billingChangingPlan: "Changing plan…",
  billingCheckoutNoMembers:
    "Add an active organization member before choosing a subscription.",
  billingCheckoutOverCapacity:
    "This organization has more than 10 active members. Reduce the roster to 10 before choosing a subscription.",
  billingCurrentPlan: "Current plan",
  billingCustomOrganizationWebOnly:
    "Custom organizations subscribe on the web. Open Tearleads in a browser to choose a plan.",
  billingDeleting: "Deleting remote data",
  billingDisabled: "Sync disabled",
  billingDowngradePlan: "Downgrade",
  billingHistoryActivityTab: "Activity",
  billingHistoryEmpty: "No billing events yet.",
  billingHistoryEventsTab: "Events",
  billingHistoryTabsLabel: "Billing history sections",
  billingHistoryTitle: "Billing history",
  billingIdentityPending: "Billing account is still updating. Try again.",
  billingEligibilityAdminRequired:
    "You must be an organization admin to purchase sync.",
  billingEligibilityBuyerMismatch:
    "This subscription belongs to another buyer. Restore purchases from that buyer's account or contact support.",
  billingEligibilityExistingSubscription:
    "Manage or cancel the existing subscription before starting another purchase.",
  billingEligibilityPersonalRequired:
    "Native purchases can only fund your personal organization.",
  billingEligibilityStripeConflict:
    "Cancel the web subscription before purchasing through the app.",
  billingEligibilityTerminal:
    "This organization can no longer be purchased for. Select its replacement organization.",
  billingEligibilityUnavailable:
    "Couldn't verify purchase eligibility. Refresh and try again.",
  billingLocal: "Local only",
  billingManageSubscription: "Manage subscription",
  billingManageSubscriptionFailed:
    "Could not open subscription management. Try again.",
  billingNativeCheckoutUnavailable:
    "Store checkout could not be prepared. Tap Subscribe again; restart the app if it continues.",
  billingNativeCheckoutUnregistered:
    "Store checkout is unavailable in this app build. Update the app; contact support if you already have the latest version.",
  billingNoOptions: "No subscription options are available right now.",
  billingOptionsUnavailable: "Couldn't load subscription plans. Try again.",
  billingPlanChangeTiming:
    "Upgrades take effect immediately with a store-managed mid-cycle adjustment. Downgrades start at the next renewal; use Manage subscription to change a scheduled downgrade.",
  billingPlanScheduled: "Scheduled",
  billingPlanScheduledCapacityConflict:
    "The scheduled plan cannot cover the current roster. Use Manage subscription to change it.",
  billingPlanUpdating: "Updating…",
  billingProviderStalled:
    "Billing stopped responding. Restart the app and try again.",
  billingPurchaseUnavailable: "To subscribe, open Tearleads in a web browser.",
  billingPurged: "Remote data purged",
  purgeRecoveryBillingRequired:
    "A replacement organization is ready. Activate sync billing to restore your retained local data.",
  purgeRecoveryFailed:
    "Could not continue recovery. Refresh to retry without creating another replacement.",
  purgeRecoveryFinalizing:
    "Billing is active. Restoring retained local data to the replacement organization…",
  purgeRecoveryPreparing:
    "Preparing a replacement organization for your retained local data…",
  purgeRecoveryRetry: "Retry recovery",
  recoveredOrganizationName: "Recovered Organization",
  billingRestore: "Restore purchases",
  billingRestoring: "Restoring...",
  billingRetryOptions: "Retry plans",
  billingSubscriptionMoveTitle: "Restore to a new organization?",
  billingSubscriptionMoveMessage:
    "This checks the Apple or Google account on this device, creates a new organization, and moves the Tearleads subscription there. The previous organization will stop syncing, and its remote sync data becomes eligible for permanent deletion after 30 days. Its encrypted data and identity keys are not moved. If you need that data, cancel and recover the original identity in Identity Manager first.",
  billingSubscriptionMoveConfirm: "Restore to new organization",
  billingStartTrial: "Start free trial",
  billingStartingTrial: "Starting trial...",
  billingSubscribe: "Subscribe",
  billingSubscribing: "Processing purchase...",
  billingSyncOff:
    "This organization is local-only. Subscribe to sync it across devices.",
  billingSyncOn: "Sync is on for this organization.",
  billingSyncSeatUnavailable:
    "You can't sync because every licensed seat is in use.",
  billingTitle: "Sync billing",
  billingTrialing: "Free trial",
  billingTrialUnavailable: "The free trial is no longer available.",
  billingUnavailable: "Billing details didn't load. Try Refresh.",
  billingUpgradePlan: "Upgrade",
  builtIn: "Built-in",
  cancel: "Cancel",
  container: "Folder",
  containerId: "Folder ID",
  copySigningKeyAction: "Copy signing key fingerprint",
  copyUserIdAction: "Copy user ID",
  created: "Created",
  create: "Create",
  creatingOrganization: "Creating organization...",
  clear: "Clear",
  columns: "Columns",
  columnsMenuStateOff: "Off",
  columnsMenuStateOn: "On",
  directory: "Roster",
  directoryUnavailable: "The roster hasn't synced yet. Try Refresh.",
  directContainerLinks: "Shared folders",
  disabled: "Disabled",
  disabledAt: "Disabled at",
  disabledBy: "Disabled by",
  disableRosterEntryAction: "Disable User",
  approveLeaveRequestAction: "Approve Leave Request",
  leaveRequested: "Asked to leave",
  deleteGroupAction: "Delete Group",
  done: "Done",
  edit: "Edit",
  editRosterEntryAction: "Edit Roster Entry",
  failedLoadDirectoryGroups: "Failed to load organization roster or groups.",
  failedLoadDataUsage: "Failed to load organization data usage.",
  failedLoadBillingHistory: "Failed to load billing history.",
  failedRestorePurchases: "Failed to restore purchases.",
  nativeClaimConflict:
    "This subscription cannot be moved here. Cancel any existing web subscription and try again.",
  nativeClaimNotFound:
    "No active native subscription was found for this store account.",
  nativeClaimTimedOut:
    "The billing server did not respond. Check your connection and try Restore again.",
  nativeClaimPending:
    "The purchase was restored, but verification is still pending. Try Restore again shortly.",
  failedSubscribe: "Purchase failed.",
  failedLoadGrants: "Failed to load organization grants.",
  failedLoadGroupContainers: "Couldn't load the folders shared with groups.",
  failedLoadGroupMembers: "Failed to load group members.",
  groupNameUnavailable: "Group details are unavailable. Refresh and try again.",
  unreadableGroupName: "Group name unavailable",
  failedLoadOrganizations: "Failed to load organizations.",
  failedLoadUserDetail: "Failed to load user detail.",
  failedCreateProfileDocument: "Failed to create profile document.",
  profileNeedsIdentityLink:
    "Verify this person's identity link to create their roster profile.",
  failedCreateOrganization: "Failed to create organization.",
  failedUpdateRosterEntry: "Failed to update roster entry.",
  firstName: "First name",
  grants: "Grants",
  grantDetail: "Grant Detail",
  grantsUnavailable: "Grants haven't synced yet. Try Refresh.",
  grantUnavailable: "This grant is no longer in the organization.",
  groupContainerLinks: "Folders shared with groups",
  group: "Group",
  groupDetailTabsLabel: "Group detail sections",
  groupLinksTab: "Links",
  groupName: "Group name",
  groups: "Groups",
  rosterIdentity: "Roster user or identity link",
  rosterUser: "Roster user",
  chooseRosterUser: "Select a roster user",
  pasteIdentityLink: "Or paste an identity link",
  importUserAction: "Add by Identity Link",
  importUserSubmitAction: "Verify and Add",
  importUserBusy: "Verifying identity and adding to the roster...",
  importUserNamesNote:
    "The name is encrypted on this device before it is saved to their roster profile.",
  importRosterEntryIntoContactsAction: "Import Into Contacts",
  joined: "Joined",
  lastName: "Last name",
  loadingBilling: "Loading billing...",
  loadingBillingHistory: "Loading billing history...",
  loadingGrants: "Loading grants...",
  loadingOrganizationProfile: "Loading organization profile...",
  loadingOrganizations: "Loading organizations...",
  loadingOrganizationsDescription: "Fetching the organizations you belong to.",
  loadingOrganizationsTitle: "Loading your organizations",
  loadingPolicyHistory: "Loading policy history...",
  loadingOlderPolicyHistory: "Loading older changes…",
  loadOlderPolicyHistory: "Load older changes",
  failedLoadOlderPolicyHistory: "Older changes could not be loaded.",
  loadingProfileDocument: "Loading profile document...",
  loadingUserDetail: "Loading user detail...",
  members: "Members",
  menuNavLabel: "Org Manager sections",
  metadataAccessEpoch: "Metadata access epoch",
  metadataAccessStateHash: "Metadata access state hash",
  metadataDocumentId: "Metadata document ID",
  nickname: "Nickname",
  noDirectUsers: "No roster entries.",
  noDirectContainerLinks: "No folders shared yet.",
  noGroupContainerLinks: "No folders shared with groups yet.",
  noGroupMembers: "No group members.",
  noGroups: "No groups.",
  noMembershipChanges: "No membership changes.",
  policyGroupCreated: "Group created",
  policyGroupUpdated: "Group updated",
  policyGroupDeleted: "Group deleted",
  policyGroupDetailsUnavailable:
    "Group change details are unavailable. Try Refresh when online.",
  policyGroupDetailsGone:
    "Details of this deleted group are no longer available.",
  policyUpdated: "Policy updated.",
  policyKeyRotated: "Group key rotated",
  policyContainerAccess: "Folder access",
  none: "None",
  noPolicyHistory: "No policy history.",
  noUserContainerLinks: "No folders shared with individual users.",
  noPolicy: "No policy",
  newGroupAction: "New Group",
  newOrganizationAction: "New Organization",
  organization: "Organization",
  organizationDetailTabsLabel: "Organization detail sections",
  organizationId: "Organization ID",
  organizations: "Organizations",
  organizationName: "Organization name",
  organizationProfileUnavailable:
    "The organization profile hasn't synced yet. Try Refresh.",
  openRosterEntryAction: "Open Roster Entry",
  personalOrganizationOwner: "Personal organization owner",
  personalOrganizationOwnerProtection:
    "The owner must remain an active member and admin of their personal organization.",
  policyChangeAdded: "added",
  policyChangeAddedAs: "added as",
  policyChangeChangedFrom: "changed from",
  policyChangeStatusAdded: "Added",
  policyChangeStatusRemoved: "Removed",
  policyChangeStatusRoleChanged: "Role changed",
  policyChangeRemoved: "removed",
  policyChangeTo: "to",
  policyHistory: "Policy history",
  policyHistoryUnavailable: "Policy history hasn't synced yet. Try Refresh.",
  policyRoleNone: "none",
  policyRoleTransitionSeparator: "->",
  policySignedBy: "signed by",
  policyVersion: "Version",
  principal: "Shared with",
  profile: "Profile",
  profileDocument: "Profile document",
  profileDocumentId: "Profile document ID",
  profileDocumentUnavailable: "This profile hasn't synced yet. Try Refresh.",
  rosterDetailTabsLabel: "Roster detail sections",
  remove: "Remove",
  removingMember: "Removing...",
  revoke: "Revoke",
  revokeGrantConfirmationMessage:
    "This grant is removed right away, and the group or user loses access to this folder through it.",
  revokeGrantConfirmationTitle: "Revoke grant",
  revokingGrant: "Revoking...",
  restoredSubscriptionOrganizationName: "Restored Subscription",
  role: "Role",
  rowActionsButtonPrefix: "Actions for",
  rowActionsColumn: "Actions",
  save: "Save",
  selectGroup: "Select a group.",
  selectOrganization: "Select or create an organization.",
  self: "You",
  syncSeatUnavailable: "Can't sync — no seat",
  signingKey: "Signing key",
  status: "Status",
  subjectId: "Subject ID",
  subjectType: "Subject type",
  syncingDirectory: "Syncing roster",
  syncingOrganizationProfile: "Syncing organization profile...",
  syncingProfileDocument: "Syncing profile document...",
  twoFactor: "Two-factor",
  twoFactorNotRequired: "Not required",
  twoFactorRequire: "Require",
  twoFactorRequired: "Required to use this organization",
  twoFactorRequiredNotice:
    "This organization requires two-factor authentication for your account. Until you set it up, its data stays as it was and changes are refused.",
  twoFactorSetUpAction: "Set up two-factor",
  twoFactorStopRequiring: "Stop requiring",
  uninitialized: "Uninitialized",
  unnamedOrganization: "Untitled organization",
  updated: "Updated",
  usage: "Usage",
  user: "User",
  userContainerLinks: "Folders shared with individual users",
  userDetailUnavailable: "This roster entry hasn't synced yet. Try Refresh.",
  userId: "User ID",
  userNotFound: "User not found.",
} as const;

export function getOrgManagerBillingStatusLabel(
  status: OrganizationBillingStatus,
): string {
  switch (status) {
    case "local":
      return ORG_MANAGER_LABELS.billingLocal;
    case "trialing":
      return ORG_MANAGER_LABELS.billingTrialing;
    case "active":
      return ORG_MANAGER_LABELS.billingActive;
    case "disabled":
      return ORG_MANAGER_LABELS.billingDisabled;
    case "deleting":
      return ORG_MANAGER_LABELS.billingDeleting;
    case "purged":
      return ORG_MANAGER_LABELS.billingPurged;
    default:
      return status;
  }
}

export function getOrgManagerTrialDaysLabel(days: number): string {
  return `${days} day${days === 1 ? "" : "s"} left`;
}

/** Friendly labels for the RevenueCat lifecycle events the webhook records. */
const ORG_MANAGER_BILLING_EVENT_LABELS: Readonly<Record<string, string>> = {
  CANCELLATION: "Cancellation scheduled",
  EXPIRATION: "Expired",
  INITIAL_PURCHASE: "Subscription started",
  INVOICE_PAID: "Invoice paid",
  NON_RENEWING_PURCHASE: "Purchased",
  PRODUCT_CHANGE: "Plan changed",
  RENEWAL: "Renewed",
  SUBSCRIPTION_EXTENDED: "Extended",
  SUBSCRIPTION_PAUSED: "Paused",
  TEMPORARY_ENTITLEMENT_GRANT: "Access granted",
  TRANSFER_IN: "Subscription moved here",
  TRANSFER_OUT: "Subscription moved away",
  UNCANCELLATION: "Resumed",
  free_trial_expired: "Free trial expired",
  free_trial_initialized: "Free trial started",
  licensed_seat_count_decreased: "Licensed seats decreased",
  licensed_seat_count_increased: "Licensed seats increased",
  licensed_seat_count_initialized: "Licensed seats initialized",
  licensed_seat_count_reset: "Licensed seats reset",
};

/**
 * Maps a raw RevenueCat event type to its friendly activity label. Unknown
 * types fall back to a title-cased rendering of the raw type (for example
 * `BILLING_ISSUE` becomes "Billing issue") so new provider events still read
 * as words rather than SCREAMING_SNAKE_CASE.
 */
export function getOrgManagerBillingEventLabel(eventType: string): string {
  const label = ORG_MANAGER_BILLING_EVENT_LABELS[eventType];
  if (label !== undefined) {
    return label;
  }
  const words = eventType.toLowerCase().split("_").filter(Boolean).join(" ");
  if (words.length === 0) {
    return eventType;
  }
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function getOrgManagerEpochLabel(keyEpoch: number): string {
  return `Epoch ${keyEpoch}`;
}

export function getOrgManagerMemberCountLabel(memberCount: number): string {
  return `${memberCount} member${memberCount === 1 ? "" : "s"}`;
}

export function getOrgManagerSeatsLabel(seats: number): string {
  return `${seats} licensed seat${seats === 1 ? "" : "s"}`;
}

export function getOrgManagerSeatsInUseLabel(
  assignedSeats: number,
  licensedSeats: number,
): string {
  return `${assignedSeats} of ${licensedSeats} seats in use`;
}

export function getOrgManagerPeriodEndsLabel(dateLabel: string): string {
  return `Current period ends ${dateLabel}`;
}

export function getOrgManagerTrialEndsLabel(dateLabel: string): string {
  return `Trial ends ${dateLabel}`;
}

export function getOrgManagerPolicyAddedLabel(
  memberLabel: string,
  role: string | null | undefined,
): string {
  return role
    ? `${memberLabel} ${ORG_MANAGER_LABELS.policyChangeAddedAs} ${role}`
    : `${memberLabel} ${ORG_MANAGER_LABELS.policyChangeAdded}`;
}

export function getOrgManagerPolicyRemovedLabel(memberLabel: string): string {
  return `${memberLabel} ${ORG_MANAGER_LABELS.policyChangeRemoved}`;
}

export function getOrgManagerPolicyChangeTypeLabel(
  changeType: "added" | "removed" | "role_changed",
): string {
  switch (changeType) {
    case "added":
      return ORG_MANAGER_LABELS.policyChangeStatusAdded;
    case "removed":
      return ORG_MANAGER_LABELS.policyChangeStatusRemoved;
    case "role_changed":
      return ORG_MANAGER_LABELS.policyChangeStatusRoleChanged;
    default:
      return changeType;
  }
}

export function getOrgManagerPolicyRoleChangedLabel(
  memberLabel: string,
  previousRoleLabel: string,
  nextRoleLabel: string,
): string {
  return `${memberLabel} ${ORG_MANAGER_LABELS.policyChangeChangedFrom} ${previousRoleLabel} ${ORG_MANAGER_LABELS.policyChangeTo} ${nextRoleLabel}`;
}

export function getOrgManagerPolicyRoleLabel(
  role: string | null | undefined,
): string {
  return role ?? ORG_MANAGER_LABELS.policyRoleNone;
}

export function getOrgManagerPolicyRoleTransitionLabel(
  previousRoleLabel: string,
  nextRoleLabel: string,
): string {
  return `${previousRoleLabel} ${ORG_MANAGER_LABELS.policyRoleTransitionSeparator} ${nextRoleLabel}`;
}

export function getOrgManagerPolicySignatureLabel(
  signedAtLabel: string,
  signerLabel: string,
): string {
  return `${signedAtLabel} - ${ORG_MANAGER_LABELS.policySignedBy} ${signerLabel}`;
}

export function getOrgManagerPolicyVersionLabel(version: number): string {
  return `${ORG_MANAGER_LABELS.policyVersion} ${version}`;
}

/**
 * A group's signed name, or null when no member can open it or it is not yet
 * hydrated. Anything that acts on a group by name must refuse a null name.
 */
export function groupSignedName(
  group:
    | { readonly name: string; readonly nameUnreadable: boolean }
    | undefined,
): string | null {
  return !group || group.nameUnreadable || group.name === ""
    ? null
    : group.name;
}

/** A group without a readable name shows a placeholder rather than a blank. */
export function groupDisplayName(group: {
  readonly name: string;
  readonly nameUnreadable: boolean;
}): string {
  return groupSignedName(group) ?? ORG_MANAGER_LABELS.unreadableGroupName;
}
