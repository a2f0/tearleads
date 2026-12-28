import type {
  OrganizationDirectory,
  OrganizationGroupSummary,
  OrganizationPolicyHistory,
} from "@tearleads/client-sdk";
import { useEffect, useId, useRef, useState } from "react";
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
import type { OpenPolicyHistoryRoute } from "../hooks/useOrgManagerRoute";
import { ORG_MANAGER_LABELS } from "../labels";
import { PolicyHistorySection } from "../policy-history/PolicyHistory";
import type { PolicyHistoryHydrationStatus } from "../policy-history/policyHistoryHydrationState";
import { selectPolicyHistoryTab } from "../policy-history/selectPolicyHistoryTab";
import type { OrgManagerPolicyHistoryRoute } from "../routes";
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
  memberGroupId,
  openPolicyHistoryRoute,
  organizationId,
  pending,
  policyHistory,
  policyHistoryHydration = "ready",
  policyHistoryPending,
  policyHistoryRoute,
  loadMoreHistory,
  profileDisplayNamesByUserId = EMPTY_PROFILE_DISPLAY_NAMES,
}: {
  directory: OrganizationDirectory | null;
  groups: readonly OrganizationGroupSummary[];
  memberGroupId: string | null;
  openPolicyHistoryRoute: OpenPolicyHistoryRoute;
  organizationId: string;
  // The directory (which the profile editor derives `canEdit` from) has not
  // settled yet.
  pending: boolean;
  policyHistory: OrganizationPolicyHistory | null;
  policyHistoryHydration?: PolicyHistoryHydrationStatus | undefined;
  // Policy history runs its own refresh, so it settles separately.
  policyHistoryPending: boolean;
  policyHistoryRoute: OrgManagerPolicyHistoryRoute | null;
  loadMoreHistory?: (() => Promise<void>) | undefined;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
}) {
  const idPrefix = useId();
  const activeTab: OrganizationDetailTabId = policyHistoryRoute
    ? "policy-history"
    : "profile";
  const [organizationName, setOrganizationName] = useState<string | null>(null);

  // Only a change of organization returns to its profile: the first one shown
  // may have been opened by a link to its policy history.
  const shownOrganizationIdRef = useRef(organizationId);
  useEffect(() => {
    if (shownOrganizationIdRef.current === organizationId) {
      return;
    }
    shownOrganizationIdRef.current = organizationId;
    setOrganizationName(null);
    openPolicyHistoryRoute(null, { replace: true });
  }, [openPolicyHistoryRoute, organizationId]);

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
        activeTab={activeTab}
        idPrefix={idPrefix}
        label={ORG_MANAGER_LABELS.organizationDetailTabsLabel}
        onSelect={(tab) =>
          selectPolicyHistoryTab({
            openPolicyHistoryRoute,
            policyHistoryRoute,
            selected: tab === "policy-history",
          })
        }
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
        {policyHistoryRoute ? (
          <PolicyHistorySection
            directory={directory}
            groups={groups}
            history={policyHistory}
            hydrationStatus={policyHistoryHydration}
            loadMore={loadMoreHistory}
            memberGroupId={memberGroupId}
            openRoute={openPolicyHistoryRoute}
            pending={policyHistoryPending}
            profileDisplayNamesByUserId={profileDisplayNamesByUserId}
            route={policyHistoryRoute}
          />
        ) : null}
      </MiniAppTabPanel>
    </section>
  );
}
