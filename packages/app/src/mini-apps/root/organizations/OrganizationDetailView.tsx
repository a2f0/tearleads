import type { RootOrganizationDetail } from "@tearleads/client-sdk";
import { useCallback, useId } from "react";
import {
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../components/mini-app/MiniAppLayout";
import { useRootAdminClient } from "../../../providers/engine/useRootAdminClient";
import { useRootRequest } from "../jobs/useRootRequest";
import { OrganizationRevenuecatEvents } from "../revenuecat/OrganizationRevenuecatEvents";
import { ROOT_ORGANIZATION_TABS, type RootOrganizationTab } from "../routes";
import { useRootRefresh } from "../tables/useRootRefresh";
import { OrganizationBilling } from "./OrganizationBilling";
import { OrganizationBillingHistory } from "./OrganizationBillingHistory";
import { OrganizationDataUsage } from "./OrganizationDataUsage";
import { OrganizationIdentities } from "./OrganizationIdentities";
import { OrganizationOverview } from "./OrganizationOverview";

// The tabs drawn from the loaded organization detail.
function OrganizationDetailTabs({
  activeTab,
  detail,
  detailLoading,
  organizationId,
  onRefreshDetail,
  onSelectIdentity,
}: {
  activeTab: RootOrganizationTab;
  detail: RootOrganizationDetail;
  detailLoading: boolean;
  organizationId: string;
  onRefreshDetail: () => void;
  onSelectIdentity: (userId: string) => void;
}) {
  return (
    <>
      {activeTab === "overview" && <OrganizationOverview detail={detail} />}
      {activeTab === "billing" && (
        <>
          <OrganizationBilling
            billing={detail.billing}
            stripe={detail.stripe}
          />
          <OrganizationRevenuecatEvents
            detailLoading={detailLoading}
            onRefreshDetail={onRefreshDetail}
            organizationId={organizationId}
            onSelectIdentity={onSelectIdentity}
          />
        </>
      )}
      {activeTab === "history" && (
        <OrganizationBillingHistory entries={detail.history} />
      )}
    </>
  );
}

export function OrganizationDetailView({
  organizationId,
  activeTab,
  onTabChange,
  onSelectIdentity,
}: {
  organizationId: string;
  activeTab: RootOrganizationTab;
  onTabChange: (tab: RootOrganizationTab) => void;
  onSelectIdentity: (userId: string) => void;
}) {
  const root = useRootAdminClient();
  const idPrefix = useId();
  const load = useCallback(
    () => root.loadOrganization(organizationId),
    [organizationId, root],
  );
  const { refresh, state } = useRootRequest(load);
  const detail = state.data;
  const loading = state.status === "loading";
  // The Identities and Data Usage tabs, and the Billing tab's deliveries,
  // register their own Refresh above this one while open.
  useRootRefresh({ loading, refresh });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>{detail?.organization.organizationId || "Organization"}</h2>
      </MiniAppSectionHeading>
      <MiniAppTabList
        activeTab={activeTab}
        idPrefix={idPrefix}
        label="Organization details"
        onSelect={onTabChange}
        tabs={ROOT_ORGANIZATION_TABS}
      />
      <MiniAppTabPanel activeTab={activeTab} idPrefix={idPrefix}>
        {activeTab === "data-usage" ? (
          <OrganizationDataUsage organizationId={organizationId} />
        ) : activeTab === "identities" ? (
          <OrganizationIdentities
            organizationId={organizationId}
            onSelectIdentity={onSelectIdentity}
          />
        ) : (
          <>
            {state.status === "failed" && (
              <MiniAppStatus tone="error">{state.message}</MiniAppStatus>
            )}
            {detail ? (
              <OrganizationDetailTabs
                activeTab={activeTab}
                detail={detail}
                detailLoading={loading}
                organizationId={organizationId}
                onRefreshDetail={refresh}
                onSelectIdentity={onSelectIdentity}
              />
            ) : (
              loading && <MiniAppStatus>Loading organization...</MiniAppStatus>
            )}
          </>
        )}
      </MiniAppTabPanel>
    </MiniAppSection>
  );
}
