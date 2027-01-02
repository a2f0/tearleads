import { useOutsideLapsedOrganizationIds } from "../../providers/billing/useBillingBlockedOrganizationIds";

/**
 * Whether an organization *other than* the active one cannot sync because its
 * billing lapsed. Delegates to `useOutsideLapsedOrganizationIds` so the sync
 * tray and Explorer resolve non-active 402 blocks identically.
 */
export function useOtherOrganizationBillingBlocked(
  input: Parameters<typeof useOutsideLapsedOrganizationIds>[0],
): boolean {
  return useOutsideLapsedOrganizationIds(input).length > 0;
}
