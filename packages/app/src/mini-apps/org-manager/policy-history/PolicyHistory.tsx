import type {
  OrganizationDirectory,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationPolicyHistory,
} from "@tearleads/client-sdk";
import { useMemo, useState } from "react";
import {
  MiniAppSection,
  MiniAppStatePanel,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { EMPTY_PROFILE_DISPLAY_NAMES } from "../display";
import type { OpenPolicyVersion } from "../hooks/useOrgManagerRoute";
import { ORG_MANAGER_LABELS } from "../labels";
import { LoadOlderHistoryButton } from "./LoadOlderHistoryButton";
import { PolicyHistoryDetail } from "./PolicyHistoryDetail";
import { PolicyHistoryTable } from "./PolicyHistoryTable";
import {
  getPolicyHistoryRows,
  type PolicyHistoryNames,
} from "./policyHistoryEntries";
import type { PolicyHistoryHydrationStatus } from "./policyHistoryHydrationState";
import { POLICY_HISTORY_LABELS } from "./policyHistoryLabels";

type PolicyHistoryPages =
  OrganizationGroupPolicyHistory | OrganizationPolicyHistory;

/**
 * The versions, or in their place the one the route names. It is read from the
 * current pages, so an open version follows names that arrive late. Focus
 * follows a reader from the row they open to its version, and back.
 */
function PolicyHistoryVersions({
  history,
  hydrationStatus,
  loadMore,
  names,
  onOpen,
  openStateHash,
  pending,
}: {
  history: PolicyHistoryPages;
  hydrationStatus: PolicyHistoryHydrationStatus;
  loadMore: (() => Promise<void>) | undefined;
  names: PolicyHistoryNames;
  onOpen: (stateHash: string) => void;
  openStateHash: string | null;
  pending: boolean;
}) {
  // The version last opened from its row here, not by following a link.
  const [visitedStateHash, setVisitedStateHash] = useState<string | null>(null);
  const rows = useMemo(
    () => getPolicyHistoryRows(history.entries, hydrationStatus),
    [history.entries, hydrationStatus],
  );
  const openRow = rows.find(({ entry }) => entry.stateHash === openStateHash);

  if (openRow) {
    return (
      <PolicyHistoryDetail
        focusOnOpen={openStateHash === visitedStateHash}
        key={openRow.entry.stateHash}
        names={names}
        row={openRow}
      />
    );
  }

  if (openStateHash !== null && pending) {
    return <LoadingPolicyHistory />;
  }

  return (
    <>
      {openStateHash !== null ? (
        <MiniAppStatus className="org-manager-hint">
          {POLICY_HISTORY_LABELS.versionNotLoaded}
        </MiniAppStatus>
      ) : rows.length === 0 ? (
        <MiniAppStatus className="org-manager-hint">
          {ORG_MANAGER_LABELS.noPolicyHistory}
        </MiniAppStatus>
      ) : (
        <PolicyHistoryTable
          focusOnOpen={visitedStateHash}
          names={names}
          onOpen={(stateHash) => {
            setVisitedStateHash(stateHash);
            onOpen(stateHash);
          }}
          rows={rows}
        />
      )}
      {history.nextBeforeVersion != null && loadMore ? (
        <LoadOlderHistoryButton key={history.principalId} load={loadMore} />
      ) : null}
    </>
  );
}

function LoadingPolicyHistory() {
  return (
    <MiniAppStatePanel busy title={ORG_MANAGER_LABELS.loadingPolicyHistory} />
  );
}

export function PolicyHistorySection({
  directory,
  groups,
  history,
  hydrationStatus = "ready",
  loadMore,
  memberGroupId = null,
  openStateHash,
  openVersion,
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
  /** The one version to show in place of the list, by its state hash. */
  openStateHash: string | null;
  openVersion: OpenPolicyVersion;
  // History arrives on its own refresh, well after the section first renders,
  // so an absent history is only reportable as unavailable once it has settled.
  pending?: boolean | undefined;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
}) {
  if (!history) {
    return (
      <MiniAppSection>
        {pending ? (
          <LoadingPolicyHistory />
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
      <PolicyHistoryVersions
        history={history}
        hydrationStatus={hydrationStatus}
        loadMore={loadMore}
        names={{
          directory,
          groups,
          memberGroupId,
          profileDisplayNamesByUserId,
        }}
        onOpen={openVersion}
        openStateHash={openStateHash}
        pending={pending}
      />
    </MiniAppSection>
  );
}
