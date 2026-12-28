import { useWindowRefreshMenuItem } from "@tearleads/windowing";
import {
  MiniAppButton,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
  MiniAppToolbar,
} from "../../../components/mini-app/MiniAppLayout";
import { PendingBlobDeletionTable } from "./PendingBlobDeletionTable";
import type { PendingBlobDeletionLoader } from "./pendingBlobDeletionState";
import { usePendingBlobDeletions } from "./usePendingBlobDeletions";

const DEFAULT_DESCRIPTION =
  "Server snapshot of unreferenced encrypted blobs. Eligibility is not a deletion deadline; maintenance may retry later. Reattaching before collection cancels deletion. This is not a recovery or attachment-history view.";

const CONTINUED_EMPTY_MESSAGE =
  "No pending deletions matched this page. Select Load more to continue checking.";

export function PendingBlobDeletionView({
  description = DEFAULT_DESCRIPTION,
  emptyMessage,
  request,
  showOrganization = false,
}: {
  description?: string;
  emptyMessage?: string;
  request: PendingBlobDeletionLoader;
  showOrganization?: boolean;
}) {
  const { state, refresh, loadMore } = usePendingBlobDeletions(request);
  const loading = state.status === "idle" || state.status === "loading";
  const resolvedEmptyMessage =
    state.status === "ready" &&
    state.rows.length === 0 &&
    state.nextAfterId !== null
      ? CONTINUED_EMPTY_MESSAGE
      : emptyMessage;
  // Above a host's own Refresh while this view is open, as Org Manager's On
  // device tab does, so the toolbar Refresh reloads the queue.
  useWindowRefreshMenuItem({
    disabled: loading,
    onRefresh: refresh,
    priority: 100,
    refreshing: loading,
  });
  return (
    <MiniAppSection>
      <MiniAppSectionHeading>
        <h2>Pending deletion</h2>
      </MiniAppSectionHeading>
      <MiniAppStatus>{description}</MiniAppStatus>
      {state.status === "failed" ? (
        <MiniAppStatus tone="error">{state.message}</MiniAppStatus>
      ) : (
        <PendingBlobDeletionTable
          {...(resolvedEmptyMessage === undefined
            ? {}
            : { emptyMessage: resolvedEmptyMessage })}
          loading={loading}
          rows={state.status === "idle" ? [] : state.rows}
          showOrganization={showOrganization}
        />
      )}
      {state.status === "ready" && state.nextAfterId !== null && (
        <MiniAppToolbar>
          <MiniAppButton onClick={loadMore}>Load more</MiniAppButton>
        </MiniAppToolbar>
      )}
    </MiniAppSection>
  );
}
