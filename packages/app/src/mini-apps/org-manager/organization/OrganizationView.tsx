import type {
  OrganizationDirectory,
  OrganizationGroupSummary,
  OrganizationPolicyHistory,
} from "@tearleads/client-sdk";
import { useEffect, useId, useState } from "react";
import {
  MiniAppClipboardButton,
  MiniAppHeader,
  MiniAppHeaderCopy,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../components/mini-app/MiniAppLayout";
import { MiniAppRowText } from "../../../components/mini-app/rows/MiniAppRow";
import { compactFingerprint, EMPTY_PROFILE_DISPLAY_NAMES } from "../display";
import type {
  OpenPolicyVersion,
  SelectOrgManagerTab,
} from "../hooks/useOrgManagerRoute";
import { ORG_MANAGER_LABELS } from "../labels";
import { PolicyHistorySection } from "../policy-history/PolicyHistory";
import type { PolicyHistoryHydrationStatus } from "../policy-history/policyHistoryHydrationState";
import type { OrgManagerOrganizationTab } from "../routes";
import { OrganizationProfileEditor } from "./OrganizationProfileEditor";

const ORGANIZATION_DETAIL_TABS: ReadonlyArray<
  MiniAppTabDescriptor<OrgManagerOrganizationTab>
> = [
  { id: "profile", label: ORG_MANAGER_LABELS.profile },
  { id: "policy-history", label: ORG_MANAGER_LABELS.policyHistory },
];

export function OrganizationView({
  directory,
  groups,
  memberGroupId,
  openPolicyVersion,
  organizationId,
  pending,
  policyHistory,
  policyHistoryHydration = "ready",
  policyHistoryPending,
  policyStateHash,
  loadMoreHistory,
  profileDisplayNamesByUserId = EMPTY_PROFILE_DISPLAY_NAMES,
  selectTab,
  tab,
}: {
  directory: OrganizationDirectory | null;
  groups: readonly OrganizationGroupSummary[];
  memberGroupId: string | null;
  openPolicyVersion: OpenPolicyVersion;
  organizationId: string;
  // The directory (which the profile editor derives `canEdit` from) has not
  // settled yet.
  pending: boolean;
  policyHistory: OrganizationPolicyHistory | null;
  policyHistoryHydration?: PolicyHistoryHydrationStatus | undefined;
  // Policy history runs its own refresh, so it settles separately.
  policyHistoryPending: boolean;
  policyStateHash: string | null;
  loadMoreHistory?: (() => Promise<void>) | undefined;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
  selectTab: SelectOrgManagerTab;
  tab: OrgManagerOrganizationTab;
}) {
  const idPrefix = useId();
  const [organizationName, setOrganizationName] = useState<string | null>(null);

  useEffect(() => {
    setOrganizationName(null);
  }, [organizationId]);

  return (
    <section className="org-manager-panel org-manager-profile-panel">
      <MiniAppHeader className="org-manager-detail-header">
        <MiniAppHeaderCopy>
          <strong>{organizationName ?? ORG_MANAGER_LABELS.organization}</strong>
          <div className="org-manager-copyable-id">
            <MiniAppRowText muted title={organizationId}>
              {compactFingerprint(organizationId)}
            </MiniAppRowText>
            <MiniAppClipboardButton
              label={ORG_MANAGER_LABELS.copyOrganizationIdAction}
              value={organizationId}
            />
          </div>
        </MiniAppHeaderCopy>
      </MiniAppHeader>
      <MiniAppTabList
        activeTab={tab}
        idPrefix={idPrefix}
        label={ORG_MANAGER_LABELS.organizationDetailTabsLabel}
        onSelect={selectTab}
        tabs={ORGANIZATION_DETAIL_TABS}
      />
      <MiniAppTabPanel
        activeTab={tab}
        className="org-manager-detail-tab-panel"
        idPrefix={idPrefix}
      >
        <div className="org-manager-profile-tab" hidden={tab !== "profile"}>
          <OrganizationProfileEditor
            canEdit={directory?.currentUser.isOrgAdmin ?? false}
            key={organizationId}
            onNameChange={setOrganizationName}
            organizationId={organizationId}
            pending={pending}
            profileDocumentId={directory?.profileDocumentId ?? null}
          />
        </div>
        {tab === "policy-history" ? (
          <PolicyHistorySection
            directory={directory}
            groups={groups}
            history={policyHistory}
            hydrationStatus={policyHistoryHydration}
            loadMore={loadMoreHistory}
            memberGroupId={memberGroupId}
            openStateHash={policyStateHash}
            openVersion={openPolicyVersion}
            pending={policyHistoryPending}
            profileDisplayNamesByUserId={profileDisplayNamesByUserId}
          />
        ) : null}
      </MiniAppTabPanel>
    </section>
  );
}
