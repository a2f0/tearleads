import { useCallback } from "react";
import { MiniAppStatus } from "../../../components/mini-app/MiniAppLayout";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import { DataUsageView } from "../../shared/DataUsageView";
import { useRootRequest } from "../jobs/useRootRequest";
import { useRootRefresh } from "../tables/useRootRefresh";

export function OrganizationDataUsage({
  organizationId,
}: {
  organizationId: string;
}) {
  const root = useRootAdminClient();
  const load = useCallback(
    () => root.loadOrganizationDataUsage(organizationId),
    [organizationId, root],
  );
  const { refresh, state } = useRootRequest(load);
  const loading = state.status === "loading";
  // Above the organization detail's Refresh while this tab is open, so the
  // toolbar Refresh re-measures usage.
  useRootRefresh({ loading, priority: 100, refresh });
  return state.status === "failed" ? (
    <MiniAppStatus tone="error">{state.message}</MiniAppStatus>
  ) : (
    <DataUsageView
      canSync={null}
      // Usage from before a refresh is not shown as if it were measured now.
      dataUsage={state.status === "loaded" ? state.data : null}
      pending={loading}
    />
  );
}
