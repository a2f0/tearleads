import { useCallback } from "react";
import {
  MiniAppInfoHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import {
  type RootPageQuery,
  toRootPage,
  useRootPage,
} from "../organizations/useRootPage";
import { RootLoadMore } from "../tables/RootTable";
import { useRootRefresh } from "../tables/useRootRefresh";
import { RevenuecatDeliveries } from "./RevenuecatDeliveries";

export function OrganizationRevenuecatEvents({
  detailLoading,
  organizationId,
  onRefreshDetail,
  onSelectIdentity,
}: {
  /** Whether the organization these deliveries sit beside is reloading. */
  detailLoading: boolean;
  organizationId: string;
  /** Reloads that organization, alongside these deliveries. */
  onRefreshDetail: () => void;
  onSelectIdentity: (userId: string) => void;
}) {
  const root = useRootAdminClient();
  const request = useCallback(
    async (query: RootPageQuery) =>
      toRootPage(
        await root.listOrganizationRevenuecatEvents(organizationId, query),
        ({ events }) => ({ items: events }),
      ),
    [organizationId, root],
  );
  const page = useRootPage(request);
  const { items, error, loading } = page;
  // Above the organization's own Refresh while the Billing tab is open, so one
  // Refresh reloads the billing and the deliveries beside it, and stays busy
  // until both settle.
  useRootRefresh({
    loading: loading || detailLoading,
    priority: 100,
    refresh: () => {
      onRefreshDetail();
      page.refresh();
    },
  });
  return (
    <>
      <MiniAppInfoHeading>RevenueCat webhooks</MiniAppInfoHeading>
      <MiniAppStatus>
        Stored deliveries resolved to this organization, whether applied or
        ignored, and transfers that moved a purchase away from it, newest first
        by event time.
      </MiniAppStatus>
      {error && <MiniAppStatus tone="error">{error}</MiniAppStatus>}
      {items.length === 0 ? (
        <MiniAppStatus>
          {loading ? "Loading deliveries..." : "No RevenueCat deliveries."}
        </MiniAppStatus>
      ) : (
        <RevenuecatDeliveries
          deliveries={items}
          onSelectIdentity={onSelectIdentity}
        />
      )}
      <RootLoadMore label="Load more deliveries" page={page} />
    </>
  );
}
