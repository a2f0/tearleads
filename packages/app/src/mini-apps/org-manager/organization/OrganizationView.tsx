import type {
  OrganizationDirectory,
  OrganizationGroupSummary,
  OrganizationPolicyHistory,
} from "@tearleads/client-sdk";
import { useEffect, useId, useState } from "react";
import {
  MiniAppCopyValue,
  MiniAppHeader,
  MiniAppHeaderCopy,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../components/mini-app/MiniAppLayout";
import { compactFingerprint, EMPTY_PROFILE_DISPLAY_NAMES } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { PolicyHistorySection } from "../policy-history/PolicyHistory";
import { OrganizationProfileEditor } from "./OrganizationProfileEditor";

type OrganizationDetailTabId = "profile" | "policy-history";

const ORGANIZATION_DETAIL_TABS: ReadonlyArray<
  MiniAppTabDescriptor<OrganizationDetailTabId>
> = [
  { id: "profile", label: ORG_MANAGER_LABELS.profile },
  { id: "policy-history", label: ORG_MANAGER_LABELS.policyHistory },
];

export function OrganizationView({
  directory,
  groups,
  organizationId,
  pending,
  policyHistory,
  policyHistoryPending,
  loadMoreHistory,
  profileDisplayNamesByUserId = EMPTY_PROFILE_DISPLAY_NAMES,
}: {
  directory: OrganizationDirectory | null;
  groups: readonly OrganizationGroupSummary[];
  organizationId: string;
  // The directory (which the profile editor derives `canEdit` from) has not
  // settled yet.
  pending: boolean;
  policyHistory: OrganizationPolicyHistory | null;
  // Policy history runs its own refresh, so it settles separately.
  policyHistoryPending: boolean;
  loadMoreHistory?: (() => Promise<void>) | undefined;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
}) {
  const idPrefix = useId();
  const [activeTab, setActiveTab] =
    useState<OrganizationDetailTabId>("profile");
  const [organizationName, setOrganizationName] = useState<string | null>(null);

  useEffect(() => {
    setActiveTab("profile");
    setOrganizationName(null);
  }, [organizationId]);

  return (
    <section className="org-manager-panel org-manager-profile-panel">
      <MiniAppHeader className="org-manager-detail-header">
        <MiniAppHeaderCopy>
          <strong>{organizationName ?? ORG_MANAGER_LABELS.organization}</strong>
          <span>
            <MiniAppCopyValue
              display={compactFingerprint(organizationId)}
              label={ORG_MANAGER_LABELS.organizationId}
              value={organizationId}
            />
          </span>
        </MiniAppHeaderCopy>
      </MiniAppHeader>
      <MiniAppTabList
        activeTab={activeTab}
        idPrefix={idPrefix}
        label={ORG_MANAGER_LABELS.organizationDetailTabsLabel}
        onSelect={setActiveTab}
        tabs={ORGANIZATION_DETAIL_TABS}
      />
      <MiniAppTabPanel
        activeTab={activeTab}
        className="org-manager-detail-tab-panel"
        idPrefix={idPrefix}
      >
        <div
          className="org-manager-profile-tab"
          hidden={activeTab !== "profile"}
        >
          <OrganizationProfileEditor
            canEdit={directory?.currentUser.isOrgAdmin ?? false}
            key={organizationId}
            onNameChange={setOrganizationName}
            organizationId={organizationId}
            pending={pending}
            profileDocumentId={directory?.profileDocumentId ?? null}
          />
        </div>
        {activeTab === "policy-history" ? (
          <PolicyHistorySection
            directory={directory}
            groups={groups}
            history={policyHistory}
            loadMore={loadMoreHistory}
            pending={policyHistoryPending}
            profileDisplayNamesByUserId={profileDisplayNamesByUserId}
          />
        ) : null}
      </MiniAppTabPanel>
    </section>
  );
}
