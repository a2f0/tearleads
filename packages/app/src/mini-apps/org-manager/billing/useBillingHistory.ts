import type { OrganizationBillingHistoryEntry } from "@tearleads/client-sdk";
import { loadEngineBillingHistory } from "@tearleads/client-sdk/engine-workflows";
import { ORG_MANAGER_LABELS } from "../labels";
import { useBackgroundBillingRead } from "./useBackgroundBillingRead";

interface BillingHistorySnapshot {
  readonly entries: ReadonlyArray<OrganizationBillingHistoryEntry> | null;
  readonly loading: boolean;
  readonly error: string | null;
}

const NO_HISTORY: BillingHistorySnapshot = {
  entries: null,
  error: null,
  loading: false,
};

const FAILED_HISTORY: BillingHistorySnapshot = {
  ...NO_HISTORY,
  error: ORG_MANAGER_LABELS.failedLoadBillingHistory,
};

/**
 * Loads the active organization's billing lifecycle history through the SDK
 * facade (mirroring how the billing snapshot is loaded). The facade reads the
 * ACTIVE organization, so every result is scoped back to the organization that
 * requested it and stale responses are dropped. `enabled` gates the fetch:
 * the panel only requests history for org admins. Disabling it mid-load drops
 * that load and reports nothing in flight, because the panel's Refresh waits
 * on it. `reloadToken` re-fetches when it changes — pass the billing snapshot
 * so a billing refresh (the activation poll or the Refresh button) also
 * refreshes the history, keeping the two in sync instead of leaving the
 * history stale after a purchase.
 */
export function useBillingHistory(
  organizationId: string,
  enabled: boolean,
  reloadToken?: unknown,
): BillingHistorySnapshot {
  const snapshot = useBackgroundBillingRead<BillingHistorySnapshot>({
    enabled,
    failed: FAILED_HISTORY,
    failureMessage: "Failed to load billing history",
    read: async (tearleads, engineClient) => {
      const history = engineClient
        ? await loadEngineBillingHistory(engineClient, organizationId)
        : await tearleads.organizations.loadBillingHistory(organizationId);
      return history?.organizationId === organizationId
        ? { ...NO_HISTORY, entries: history.entries }
        : FAILED_HISTORY;
    },
    // Preserve already-loaded rows across a background reload (a billing
    // refresh bumps reloadToken) so the list does not flicker; only the first
    // load for an organization shows the loading state.
    onBegin: (previousValue) =>
      previousValue && previousValue.entries !== null
        ? { ...NO_HISTORY, entries: previousValue.entries }
        : { ...NO_HISTORY, loading: true },
    organizationId,
    reloadToken,
    whenDisabled: NO_HISTORY,
  });

  return snapshot ?? { ...NO_HISTORY, loading: enabled };
}
