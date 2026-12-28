import type {
  OrganizationDirectory,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationPolicyHistory,
} from "@tearleads/client-sdk";
import { useEffect, useMemo, useState } from "react";
import {
  MiniAppSection,
  MiniAppStatePanel,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { EMPTY_PROFILE_DISPLAY_NAMES } from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import { LoadOlderHistoryButton } from "./LoadOlderHistoryButton";
import { PolicyHistoryDetail } from "./PolicyHistoryDetail";
import { PolicyHistoryTable } from "./PolicyHistoryTable";
import {
  getPolicyHistoryRows,
  type PolicyHistoryNames,
} from "./policyHistoryEntries";
import type { PolicyHistoryHydrationStatus } from "./policyHistoryHydrationState";

type PolicyHistoryPages =
  OrganizationGroupPolicyHistory | OrganizationPolicyHistory;

/**
 * The versions, and the one a reader opened. It is held by its hash and read
 * from the current pages, so an open version follows names that arrive late,
 * and closes for good when a refresh drops the page it was on.
 */
function PolicyHistoryVersions({
  history,
  hydrationStatus,
  names,
}: {
  history: PolicyHistoryPages;
  hydrationStatus: PolicyHistoryHydrationStatus;
  names: PolicyHistoryNames;
}) {
  const [openStateHash, setOpenStateHash] = useState<string | null>(null);
  const rows = useMemo(
    () => getPolicyHistoryRows(history.entries, hydrationStatus),
    [history.entries, hydrationStatus],
  );
  const openRow =
    openStateHash === null
      ? undefined
      : rows.find(({ entry }) => entry.stateHash === openStateHash);
  const orphaned = openStateHash !== null && openRow === undefined;

  useEffect(() => {
    if (orphaned) {
      setOpenStateHash(null);
    }
  }, [orphaned]);

  return (
    <>
      <PolicyHistoryTable names={names} onOpen={setOpenStateHash} rows={rows} />
      {openRow ? (
        <PolicyHistoryDetail
          names={names}
          onClose={() => setOpenStateHash(null)}
          row={openRow}
        />
      ) : null}
    </>
  );
}

export function PolicyHistorySection({
  directory,
  groups,
  history,
  hydrationStatus = "ready",
  loadMore,
  memberGroupId = null,
  pending = false,
  profileDisplayNamesByUserId = EMPTY_PROFILE_DISPLAY_NAMES,
}: {
  directory: OrganizationDirectory | null;
  groups?: readonly OrganizationGroupSummary[] | undefined;
  history: PolicyHistoryPages | null;
  hydrationStatus?: PolicyHistoryHydrationStatus | undefined;
  loadMore?: (() => Promise<void>) | undefined;
  // Only an organization's history names groups.
  memberGroupId?: string | null | undefined;
  // History arrives on its own refresh, well after the section first renders,
  // so an absent history is only reportable as unavailable once it has settled.
  pending?: boolean | undefined;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
}) {
  if (!history) {
    return (
      <MiniAppSection>
        {pending ? (
          <MiniAppStatePanel
            busy
            title={ORG_MANAGER_LABELS.loadingPolicyHistory}
          />
        ) : (
          <MiniAppStatus className="org-manager-hint">
            {ORG_MANAGER_LABELS.policyHistoryUnavailable}
          </MiniAppStatus>
        )}
      </MiniAppSection>
    );
  }

  return (
    <MiniAppSection>
      {history.entries.length === 0 ? (
        <MiniAppStatus className="org-manager-hint">
          {ORG_MANAGER_LABELS.noPolicyHistory}
        </MiniAppStatus>
      ) : (
        <PolicyHistoryVersions
          history={history}
          hydrationStatus={hydrationStatus}
          names={{
            directory,
            groups,
            memberGroupId,
            profileDisplayNamesByUserId,
          }}
        />
      )}
      {history.nextBeforeVersion != null && loadMore ? (
        <LoadOlderHistoryButton key={history.principalId} load={loadMore} />
      ) : null}
    </MiniAppSection>
  );
}
