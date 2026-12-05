import {
  type OrganizationBillingSeatEventType,
  type OrganizationBillingStatus,
  operatorOrganization,
} from "@tearleads/api-shared/schema";
import {
  getLargestSyncBillingTier,
  getSyncBillingTierForSeatCount,
} from "@tearleads/validators/billing";
import { type AnyColumn, type SQL, sql } from "drizzle-orm";

interface BillingSeatCapacity {
  /** Whether the organization is the designated operator organization. */
  readonly isOperator: boolean;
  readonly seatCount: number;
  readonly status: OrganizationBillingStatus;
}

/** Whether `organizationId` is the designated operator organization. */
export function operatorOrganizationSql(
  organizationId: AnyColumn,
): SQL<boolean> {
  return sql<boolean>`exists (
    select 1 from ${operatorOrganization}
    where ${operatorOrganization.organizationId} = ${organizationId}
  )`.mapWith(Boolean);
}

/**
 * Seats to license for the organization's current members. The operator
 * organization, whose entitlement has no paid plan, licenses one seat for
 * every member, so each operator can sync however many there are; a trial
 * licenses the largest plan, and a paid organization keeps the seats it
 * bought, or the smallest plan that fits its members when it holds none.
 */
export function requiredLicensedSeatCount(
  billing: BillingSeatCapacity,
  activeMemberCount: number,
): number {
  if (billing.isOperator) {
    return activeMemberCount;
  }
  if (billing.status === "trialing") {
    return getLargestSyncBillingTier().seatLimit;
  }
  if (billing.status === "active" && billing.seatCount === 0) {
    return (
      getSyncBillingTierForSeatCount(Math.max(1, activeMemberCount)) ??
      getLargestSyncBillingTier()
    ).seatLimit;
  }
  return billing.seatCount;
}

export function licensedSeatCountChangeEventType(
  previousSeatCount: number,
  nextSeatCount: number,
): OrganizationBillingSeatEventType {
  if (previousSeatCount === 0) return "licensed_seat_count_initialized";
  return nextSeatCount > previousSeatCount
    ? "licensed_seat_count_increased"
    : "licensed_seat_count_decreased";
}
