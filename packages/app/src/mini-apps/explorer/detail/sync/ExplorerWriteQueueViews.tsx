import type {
  ContainerNode,
  DomainSyncSnapshot,
  PendingWriteQueueItem,
} from "@tearleads/client-sdk";
import { useId, useMemo, useRef } from "react";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalForm,
  MiniAppModalHighlight,
  MiniAppModalPanel,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../../components/mini-app/MiniAppLayout";
import { EXPLORER_LABELS } from "../../labels";
import {
  ExplorerWriteQueueEntryDetail,
  type WriteQueueEntryDetailActions,
} from "./ExplorerWriteQueueEntryDetail";
import { getWriteQueueItemKey, getWriteQueueItemName } from "./writeQueueItems";
import "./ExplorerWriteQueueViews.css";

export type WriteQueueDiscardMode =
  | "local-edits"
  | "local-copy"
  | "blocked-folder";

function getDiscardDialogCopy(mode: WriteQueueDiscardMode) {
  switch (mode) {
    case "local-copy":
      return {
        action: EXPLORER_LABELS.writeQueueDiscardLocalCopyAction,
        body: EXPLORER_LABELS.writeQueueDiscardLocalCopyConfirmBody,
        title: EXPLORER_LABELS.writeQueueDiscardLocalCopyConfirmTitle,
      };
    case "blocked-folder":
      return {
        action: EXPLORER_LABELS.writeQueueDiscardBlockedFolderAction,
        body: EXPLORER_LABELS.writeQueueDiscardBlockedFolderConfirmBody,
        title: EXPLORER_LABELS.writeQueueDiscardBlockedFolderConfirmTitle,
      };
    case "local-edits":
      return {
        action: EXPLORER_LABELS.writeQueueDiscardAction,
        body: EXPLORER_LABELS.writeQueueDiscardConfirmBody,
        title: EXPLORER_LABELS.writeQueueDiscardConfirmTitle,
      };
  }
}

// The dialog names the object and states the consequence: discarding deletes
// local work irreversibly, and the action sits next to Retry in the row menu,
// so a mis-tap must not be able to destroy anything.
export function WriteQueueDiscardConfirmDialog(params: {
  item: PendingWriteQueueItem;
  mode?: WriteQueueDiscardMode | undefined;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const titleId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  useModalEscapeAndFocusRestore(params.onCancel, cancelButtonRef);
  const copy = getDiscardDialogCopy(params.mode ?? "local-edits");
  return (
    <MiniAppModalBackdrop role="presentation">
      <MiniAppModalPanel
        role="dialog"
        aria-labelledby={titleId}
        aria-modal="true"
      >
        <MiniAppModalForm
          onSubmit={(event) => {
            event.preventDefault();
            params.onConfirm();
          }}
        >
          <h2 id={titleId}>{copy.title}</h2>
          <MiniAppStatus>
            <MiniAppModalHighlight>
              {getWriteQueueItemName(params.item)}
            </MiniAppModalHighlight>
            {" — "}
            {copy.body}
          </MiniAppStatus>
          <MiniAppActions>
            <MiniAppButton ref={cancelButtonRef} onClick={params.onCancel}>
              Cancel
            </MiniAppButton>
            <MiniAppButton type="submit" variant="danger">
              {copy.action}
            </MiniAppButton>
          </MiniAppActions>
        </MiniAppModalForm>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );
}

/** Why nothing queued can leave right now: offline, signed out, or billing. */
export function WriteQueueBlockers(params: {
  billingBlockedOrganizationId: string | null;
  billingBlockedOrganizationIds?: ReadonlySet<string> | undefined;
  isAuthenticated: boolean;
  online: boolean;
  organizationNamesById: ReadonlyMap<string, string>;
}) {
  const messages: string[] = [];
  if (!params.online) {
    messages.push(EXPLORER_LABELS.writeQueueWaitingForNetwork);
  }
  if (!params.isAuthenticated) {
    messages.push(EXPLORER_LABELS.writeQueueSignedOut);
  }
  const blockedOrgIds = new Set<string>(params.billingBlockedOrganizationIds);
  if (params.billingBlockedOrganizationId) {
    blockedOrgIds.add(params.billingBlockedOrganizationId);
  }
  for (const blockedOrgId of blockedOrgIds) {
    const organization =
      params.organizationNamesById.get(blockedOrgId) ?? blockedOrgId;
    messages.push(
      `${EXPLORER_LABELS.writeQueueBillingPausedMessage} ${organization}.`,
    );
  }
  if (messages.length === 0) {
    return null;
  }

  return (
    <div className="explorer-write-queue-blockers" role="status">
      {messages.join(" ")}
    </div>
  );
}

// The read's own error rides along with the label: it is what tells the user
// whether the failure is transient or needs action (e.g. an obsolete local
// schema that only a local database reset fixes).
export function WriteQueueLoadError(params: { error: string }) {
  return (
    <span role="alert">
      {EXPLORER_LABELS.writeQueueFailedToLoad} <span>{params.error}</span>
    </span>
  );
}

interface ExplorerWriteQueueEntryViewProps {
  actions?: WriteQueueEntryDetailActions | undefined;
  billingBlockedOrganizationId: string | null;
  billingBlockedOrganizationIds?: ReadonlySet<string> | undefined;
  // Why the latest pending-write read failed, or null when it succeeded.
  error: string | null;
  isAuthenticated: boolean;
  items: ReadonlyArray<PendingWriteQueueItem>;
  loading: boolean;
  nodes: ReadonlyArray<ContainerNode>;
  online: boolean;
  organizationNamesById: ReadonlyMap<string, string>;
  /** The full (objectKind, namespace, localId) key of the entry shown. */
  selectedEntryKey: string;
  snapshot: DomainSyncSnapshot;
}

function WriteQueueEntryBody(
  params: ExplorerWriteQueueEntryViewProps & {
    selectedEntry: PendingWriteQueueItem | null;
  },
) {
  const containerNamesById = useMemo(
    () => new Map(params.nodes.map((node) => [node.id, node.name])),
    [params.nodes],
  );

  if (params.selectedEntry) {
    return (
      <ExplorerWriteQueueEntryDetail
        actions={params.actions}
        billingBlockedOrganizationId={params.billingBlockedOrganizationId}
        billingBlockedOrganizationIds={params.billingBlockedOrganizationIds}
        containerNamesById={containerNamesById}
        isAuthenticated={params.isAuthenticated}
        item={params.selectedEntry}
        online={params.online}
        organizationNamesById={params.organizationNamesById}
        snapshot={params.snapshot}
      />
    );
  }

  // The entry may not have loaded yet; don't claim it is gone.
  if (params.loading) {
    return <MiniAppStatus>{EXPLORER_LABELS.writeQueueLoading}</MiniAppStatus>;
  }

  // The read failed, so an empty list is a query failure, not an empty queue.
  // Surface the error instead of falsely claiming the change finished syncing.
  if (params.error !== null) {
    return (
      <MiniAppStatus tone="error">
        <WriteQueueLoadError error={params.error} />
      </MiniAppStatus>
    );
  }

  return (
    <MiniAppStatus>
      {EXPLORER_LABELS.writeQueueEntryNotQueued}{" "}
      <code>{params.selectedEntryKey}</code>
    </MiniAppStatus>
  );
}

/**
 * One queued entry's detail in place of the whole Outgoing list: why it has
 * not synced yet and each of its pending writes. Its General section names it.
 */
export function ExplorerWriteQueueEntryView(
  params: ExplorerWriteQueueEntryViewProps,
) {
  const selectedEntry =
    params.items.find(
      (item) => getWriteQueueItemKey(item) === params.selectedEntryKey,
    ) ?? null;
  return <WriteQueueEntryBody {...params} selectedEntry={selectedEntry} />;
}
