import {
  OrganizationBillingStatus,
  OrganizationBillingSubscriptionSource,
} from "./engineProtoBillingClients";

export function activeStripeBillingRequest(organizationId: string) {
  return {
    billing: {
      activeMemberCount: 1n,
      assignedSeatCount: 1n,
      assignedUserIds: ["u-1"],
      canCancelDirectly: true,
      currentUserHasSyncSeat: true,
      organizationId,
      seatCount: 5n,
      status: OrganizationBillingStatus.ACTIVE,
      subscriptionSource: OrganizationBillingSubscriptionSource.STRIPE,
    },
    nowMs: 1_775_520_000_000n,
  };
}
