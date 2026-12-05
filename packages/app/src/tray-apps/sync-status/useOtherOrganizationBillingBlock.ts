import type {
  OrganizationBilling,
  SyncBillingGate,
} from "@tearleads/client-sdk";
import { useOutsideLapsedOrganizationIds } from "../../providers/billing/useBillingBlockedOrganizationIds";

/**
 * Whether an organization *other than* the active one cannot sync because its
 * billing lapsed. Delegates to `useOutsideLapsedOrganizationIds` so the sync
 * tray and Explorer resolve non-active 402 blocks identically.
 */
export function useOtherOrganizationBillingBlocked(input: {
  readonly gate: SyncBillingGate;
  readonly activeOrganizationId: string | null;
  /** Identifies the authenticated session; `null` while signed out. */
  readonly identityKey: string | null;
  readonly loadBilling: (
    organizationId: string,
  ) => Promise<OrganizationBilling | null>;
}): boolean {
  return useOutsideLapsedOrganizationIds(input).length > 0;
}
