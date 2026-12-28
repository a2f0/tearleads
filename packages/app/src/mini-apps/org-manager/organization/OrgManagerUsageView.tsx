import type {
  OrganizationDataUsage,
  OrganizationDeviceDataUsage,
} from "@tearleads/client-sdk";
import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import { useId } from "react";
import {
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatePanel,
  MiniAppStatus,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../components/mini-app/MiniAppLayout";
import {
  getBlobCountLabel,
  getDocumentCountLabel,
  UsageBreakdown,
  UsageMetric,
} from "../../shared/DataUsageRows";
import { DataUsageView } from "../../shared/DataUsageView";
import { DATA_USAGE_LABELS } from "../../shared/dataUsageLabels";
import type { SelectOrgManagerTab } from "../hooks/useOrgManagerRoute";
import type { OrgManagerUsageTab } from "../routes";
import type { DeviceDataUsageState } from "./deviceDataUsageState";
import { OrganizationPendingBlobDeletion } from "./OrganizationPendingBlobDeletion";
import { useDeviceDataUsage } from "./useDeviceDataUsage";

const USAGE_TABS: ReadonlyArray<MiniAppTabDescriptor<OrgManagerUsageTab>> = [
  { id: "synced", label: DATA_USAGE_LABELS.usageSyncedTab },
  { id: "device", label: DATA_USAGE_LABELS.usageDeviceTab },
  { id: "pending-deletion", label: DATA_USAGE_LABELS.usagePendingDeletionTab },
];

function DeviceDataUsageMetrics({
  usage,
}: {
  usage: OrganizationDeviceDataUsage;
}) {
  const documentBreakdown = usage.documents.breakdown
    .filter((entry) => entry.documentCount > 0)
    .map((entry) => ({
      byteLength: entry.byteLength,
      category: entry.category,
      detail: getDocumentCountLabel(entry.documentCount),
    }));

  return (
    <>
      <UsageMetric
        byteLength={usage.documents.byteLength}
        detail={getDocumentCountLabel(usage.documents.documentCount)}
        label={DATA_USAGE_LABELS.usageDocuments}
      />
      <UsageBreakdown entries={documentBreakdown} />
      <UsageMetric
        byteLength={usage.blobs.byteLength}
        detail={getBlobCountLabel(usage.blobs.blobCount)}
        label={DATA_USAGE_LABELS.usageBlobs}
      />
      <UsageMetric
        byteLength={usage.totalByteLength}
        detail={DATA_USAGE_LABELS.usageData}
        label={DATA_USAGE_LABELS.usageTotal}
      />
    </>
  );
}

function DeviceDataUsageContent({ state }: { state: DeviceDataUsageState }) {
  switch (state.status) {
    case "loading":
      return (
        <MiniAppStatePanel
          busy
          title={DATA_USAGE_LABELS.loadingDeviceDataUsage}
        />
      );
    case "unavailable":
      return (
        <MiniAppStatus>
          {DATA_USAGE_LABELS.deviceUsageUnavailable}
        </MiniAppStatus>
      );
    case "failed":
      return (
        <MiniAppStatus tone="error">
          {DATA_USAGE_LABELS.deviceUsageFailed}
        </MiniAppStatus>
      );
    case "ready":
    case "refreshing":
      return <DeviceDataUsageMetrics usage={state.usage} />;
  }
}

/**
 * What this device stores for the organization. Measures on mount (the On
 * device tab being shown) and takes over the window Refresh while open, above
 * the roster-wide refresh, so Refresh re-measures instead of re-syncing.
 */
function DeviceDataUsagePanel({ organizationId }: { organizationId: string }) {
  const { remeasure, state } = useDeviceDataUsage(organizationId);
  const measuring = state.status === "loading" || state.status === "refreshing";
  useWindowRefreshMenuItem({
    disabled: measuring,
    onRefresh: remeasure,
    priority: 100,
    refreshing: measuring,
  });

  return (
    <div>
      <MiniAppSection>
        <MiniAppSectionHeading>
          {DATA_USAGE_LABELS.deviceDataUsage}
        </MiniAppSectionHeading>
        <MiniAppStatus>{DATA_USAGE_LABELS.deviceUsageDefinition}</MiniAppStatus>
        <DeviceDataUsageContent state={state} />
      </MiniAppSection>
    </div>
  );
}

/** Org Manager's Usage view: synced (server) usage and on-device usage. */
export function OrgManagerUsageView({
  canSync,
  dataUsage,
  isOrgAdmin,
  organizationId,
  pending,
  selectTab,
  tab,
  userId,
}: {
  canSync: boolean | null;
  dataUsage: OrganizationDataUsage | null;
  isOrgAdmin: boolean | null;
  organizationId: string;
  pending: boolean;
  selectTab: SelectOrgManagerTab;
  tab: OrgManagerUsageTab;
  userId: string | null;
}) {
  const idPrefix = useId();
  const scopeKey = `${userId ?? "none"}:${organizationId}:${isOrgAdmin ? "admin" : "accessible"}`;

  return (
    <div>
      <MiniAppTabList
        activeTab={tab}
        idPrefix={idPrefix}
        label={DATA_USAGE_LABELS.usageTabsLabel}
        onSelect={selectTab}
        tabs={USAGE_TABS}
      />
      <MiniAppTabPanel
        activeTab={tab}
        className="org-manager-detail-tab-panel"
        idPrefix={idPrefix}
      >
        {tab === "pending-deletion" ? (
          isOrgAdmin === null ? (
            <MiniAppSection>
              <MiniAppSectionHeading>
                <h2>Pending deletion</h2>
              </MiniAppSectionHeading>
              <MiniAppStatePanel busy title="Loading pending deletions..." />
            </MiniAppSection>
          ) : (
            <OrganizationPendingBlobDeletion
              key={scopeKey}
              isOrgAdmin={isOrgAdmin}
              organizationId={organizationId}
            />
          )
        ) : tab === "synced" ? (
          <DataUsageView
            canSync={canSync}
            dataUsage={dataUsage}
            pending={pending}
          />
        ) : (
          <DeviceDataUsagePanel organizationId={organizationId} />
        )}
      </MiniAppTabPanel>
    </div>
  );
}
