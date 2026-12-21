import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import { useRoutedLayoutTier } from "@tearleads/windowing";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useClipboardCopy } from "../../../../components/mini-app/controls/MiniAppButton";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../../components/mini-app/keyboard/useKeyboardListNavigation";
import { MiniAppButton } from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppTable,
  MiniAppTableCell,
  type MiniAppTableColumn,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
  miniAppRowActionsColumn,
} from "../../../../components/mini-app/MiniAppTable";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../../stores/explorer/orphanedDocuments";
import { formatByteLength } from "../../../../utils/formatByteLength";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
import { resolveWriteQueueEntryCapabilities } from "../../shared/syncAttentionPresentation";
import type { WriteQueueDiscardMode } from "../sync/ExplorerWriteQueueConfirmDialog";
import { WriteQueueRowActionsCell } from "../sync/ExplorerWriteQueueRowActions";
import { getWriteQueueEntryClipboardText } from "../sync/writeQueueEntryClipboardText";
import {
  getOperationsLabel,
  getWriteQueueItemIdentity,
  getWriteQueueItemKey,
  getWriteQueueItemName,
} from "../sync/writeQueueItems";
import {
  ExplorerTransferNameCell,
  type ExplorerTransferOpenAction,
  ExplorerTransferStatusCell,
} from "./ExplorerTransferCells";
import { isBillingBlockedWrite, type OutgoingRow } from "./outgoingRows";
import "./ExplorerOutgoingTable.css";

// Rows shown before the user asks for more; a 1000-file stress upload should
// not render a 1000-row table by default.
const OUTGOING_ROW_LIMIT = 100;

const OUTGOING_COLUMNS: ReadonlyArray<MiniAppTableColumn> = [
  // The object flexes so its progress bar spans the rest of the row.
  { header: EXPLORER_LABELS.writeQueueObjectColumn, id: "object" },
  {
    header: EXPLORER_LABELS.writeQueueOrganizationColumn,
    id: "organization",
    width: "11rem",
  },
  {
    header: EXPLORER_LABELS.writeQueueOperationsColumn,
    id: "operations",
    width: "20rem",
  },
  {
    header: EXPLORER_LABELS.writeQueueQueuedColumn,
    id: "queued",
    width: "12rem",
  },
  {
    header: EXPLORER_LABELS.writeQueueStatusColumn,
    id: "status",
    width: "11rem",
  },
  miniAppRowActionsColumn(EXPLORER_LABELS.writeQueueRowActionsLabel),
];

const OUTGOING_COMPACT_COLUMNS: ReadonlyArray<MiniAppTableColumn> = [
  { header: EXPLORER_LABELS.writeQueueObjectColumn, id: "object" },
  {
    header: EXPLORER_LABELS.writeQueueStatusColumn,
    id: "status",
    width: "8rem",
  },
  miniAppRowActionsColumn(EXPLORER_LABELS.writeQueueRowActionsLabel),
];

/** Where a row's taps lead, and what its write-queue menu runs. */
export interface OutgoingRowActions {
  billingBlockedOrganizationId: string | null;
  billingBlockedOrganizationIds?: ReadonlySet<string> | undefined;
  cancelMove?: ((item: PendingWriteQueueItem) => void) | undefined;
  canDiscardRecoveryObjects?: boolean | undefined;
  confirmHeldPlace?: ((item: PendingWriteQueueItem) => void) | undefined;
  containerNamesById: ReadonlyMap<string, string>;
  openContainerInfoRoute: (containerId: string) => void;
  openDocument: (localId: string, containerId: string) => void;
  openRecovery?: (() => void) | undefined;
  openWriteQueueEntryRoute: (entryKey: string) => void;
  organizationNamesById: ReadonlyMap<string, string>;
  /** Asks to confirm; only the dialog's confirm discards. */
  requestDiscardPendingWrites: (
    item: PendingWriteQueueItem,
    mode?: WriteQueueDiscardMode,
  ) => void;
  retryPendingWrites: (item: PendingWriteQueueItem) => void;
}

function getRowName(row: OutgoingRow): string {
  return row.kind === "write"
    ? getWriteQueueItemName(row.write)
    : row.upload.item.fileName;
}

// The line under the name: a queued entry's type and id, and a file's size.
function getRowIdentity(row: OutgoingRow): string {
  switch (row.kind) {
    case "file":
      return `${EXPLORER_LABELS.uploadsFileType} · ${formatByteLength(row.upload.item.fileSize)}`;
    case "file-write":
      return `${getWriteQueueItemIdentity(row.write)} · ${formatByteLength(row.upload.item.fileSize)}`;
    case "write":
      return getWriteQueueItemIdentity(row.write);
  }
}

// A queued entry opens its folder's info or its document (routing orphans and
// dormant folders to Recovery); a file opens its document once it is stored.
function getRowOpenAction(
  row: OutgoingRow,
  name: string,
  actions: OutgoingRowActions,
): ExplorerTransferOpenAction | null {
  const label = `${EXPLORER_LABELS.writeQueueOpenObjectAction}: ${name}`;
  if (row.kind === "file") {
    const { containerId, localId, status } = row.upload.item;
    return localId !== null && (status === "imported" || status === "uploaded")
      ? { label, onOpen: () => actions.openDocument(localId, containerId) }
      : null;
  }
  const { write } = row;
  if (write.objectKind === "container") {
    const inActiveTree = actions.containerNamesById.has(write.localId);
    if (!inActiveTree && actions.openRecovery) {
      return {
        label: `${EXPLORER_LABELS.writeQueueOpenInRecoveryAction}: ${name}`,
        onOpen: () => actions.openRecovery?.(),
      };
    }
    return {
      label,
      onOpen: () => actions.openContainerInfoRoute(write.localId),
    };
  }
  if (write.objectKind === "document") {
    const { containerId } = write;
    if (containerId === null) {
      return {
        label: `${EXPLORER_LABELS.writeQueueOpenInRecoveryAction}: ${name}`,
        onOpen: () =>
          actions.openDocument(write.localId, EXPLORER_ORPHANED_DOCUMENTS_ID),
      };
    }
    return {
      label,
      onOpen: () => actions.openDocument(write.localId, containerId),
    };
  }
  return null;
}

function WriteActionsCell(params: {
  actions: OutgoingRowActions;
  /** The row's name, which a joined file takes from its upload. */
  name: string;
  write: PendingWriteQueueItem;
}) {
  const { actions, write } = params;
  const { copy } = useClipboardCopy();
  const billingBlocked = isBillingBlockedWrite(
    write,
    actions.billingBlockedOrganizationId,
    actions.billingBlockedOrganizationIds,
  );
  const caps = resolveWriteQueueEntryCapabilities({
    billingBlocked,
    item: write,
  });
  return (
    <WriteQueueRowActionsCell
      entryName={params.name}
      onCancelMove={
        (caps.canCancelDocumentMove || caps.canCancelContainerMove) &&
        actions.cancelMove
          ? () => actions.cancelMove?.(write)
          : null
      }
      onConfirmHeldPlace={
        caps.canConfirmHeldPlace && actions.confirmHeldPlace
          ? () => actions.confirmHeldPlace?.(write)
          : null
      }
      onCopy={() =>
        copy(getWriteQueueEntryClipboardText({ billingBlocked, item: write }))
      }
      onDiscard={
        caps.canDiscardLocalEdits
          ? () => actions.requestDiscardPendingWrites(write, "local-edits")
          : null
      }
      onDiscardBlockedFolder={
        actions.canDiscardRecoveryObjects &&
        caps.canDiscardBlockedContainerCreate
          ? () => actions.requestDiscardPendingWrites(write, "blocked-folder")
          : null
      }
      onDiscardLocalCopy={
        actions.canDiscardRecoveryObjects && caps.canDiscardLocalCopy
          ? () => actions.requestDiscardPendingWrites(write, "local-copy")
          : null
      }
      onOpenEntryInfo={() =>
        actions.openWriteQueueEntryRoute(getWriteQueueItemKey(write))
      }
      onRetry={caps.canRetry ? () => actions.retryPendingWrites(write) : null}
    />
  );
}

// The desktop columns only a queued entry fills: its organization, its pending
// writes, and when its oldest write was queued.
function OutgoingWriteColumns(params: {
  operations: string | null;
  organizationNamesById: ReadonlyMap<string, string>;
  write: PendingWriteQueueItem | null;
}) {
  const { write } = params;
  const organizationId = write?.organizationId ?? null;
  const queuedAt = write ? (write.createdAt ?? write.updatedAt) : null;
  return (
    <>
      <MiniAppTableCell title={organizationId ?? undefined}>
        <MiniAppTableText>
          {organizationId
            ? (params.organizationNamesById.get(organizationId) ??
              organizationId)
            : "-"}
        </MiniAppTableText>
      </MiniAppTableCell>
      <MiniAppTableCell>{params.operations ?? "-"}</MiniAppTableCell>
      <MiniAppTableCell title={queuedAt ?? undefined}>
        {formatMiniAppDateTime(queuedAt, { emptyFallback: "-" })}
      </MiniAppTableCell>
    </>
  );
}

function OutgoingTableRow(params: {
  actions: OutgoingRowActions;
  compact: boolean;
  keyboardProps?: KeyboardRovingItemProps | undefined;
  row: OutgoingRow;
}) {
  const { actions, compact, keyboardProps, row } = params;
  const write = row.kind === "file" ? null : row.write;
  const name = getRowName(row);
  const open = getRowOpenAction(row, name, actions);
  const operations = write
    ? getOperationsLabel(write, actions.containerNamesById)
    : null;
  return (
    <MiniAppTableRow interactive={open !== null} onActivate={open?.onOpen}>
      <ExplorerTransferNameCell
        details={[
          getRowIdentity(row),
          ...(compact && operations ? [operations] : []),
        ]}
        keyboardProps={keyboardProps}
        open={open}
        title={write ? (write.remoteId ?? write.localId) : undefined}
        transfer={row.transfer}
      >
        {name}
      </ExplorerTransferNameCell>
      {compact ? null : (
        <OutgoingWriteColumns
          operations={operations}
          organizationNamesById={actions.organizationNamesById}
          write={write}
        />
      )}
      {/* A file the user chose announces its failure, as Uploads did. */}
      <ExplorerTransferStatusCell
        announceError={row.kind !== "write"}
        transfer={row.transfer}
      />
      {write ? (
        <WriteActionsCell actions={actions} name={name} write={write} />
      ) : (
        <MiniAppTableCell />
      )}
    </MiniAppTableRow>
  );
}

/**
 * Everything waiting to leave this device, and this session's uploads, in one
 * table: a file appears once, with its write-queue menu while its document
 * has queued writes.
 */
export function ExplorerOutgoingTable(params: {
  actions: OutgoingRowActions;
  /** Shown in place of rows when there are none. */
  emptyMessage: ReactNode;
  rows: ReadonlyArray<OutgoingRow>;
}) {
  const { actions, rows } = params;
  const compact = useRoutedLayoutTier() === "mobile";
  const columns = compact ? OUTGOING_COMPACT_COLUMNS : OUTGOING_COLUMNS;
  const [rowLimit, setRowLimit] = useState(OUTGOING_ROW_LIMIT);
  const visibleRows = useMemo(() => rows.slice(0, rowLimit), [rowLimit, rows]);
  const canFocusRow = useCallback(
    (row: OutgoingRow) =>
      getRowOpenAction(row, getRowName(row), actions) !== null,
    [actions],
  );
  const keyboard = useKeyboardListNavigation({
    canFocusItem: canFocusRow,
    getItemKey: (row) => row.key,
    items: visibleRows,
    primary: true,
  });

  return (
    <MiniAppTableFrame className="explorer-outgoing-table mini-app-table-frame--bleed mini-app-table-frame--edges">
      <MiniAppTable
        {...keyboard.containerProps}
        aria-label={EXPLORER_LABELS.outgoingAction}
        columns={columns}
        ref={keyboard.setContainerNode}
        style={compact ? undefined : { minWidth: "66rem" }}
      >
        {visibleRows.map((row, index) => {
          const open = getRowOpenAction(row, getRowName(row), actions);
          return (
            <OutgoingTableRow
              actions={actions}
              compact={compact}
              key={row.key}
              keyboardProps={
                open
                  ? keyboard.getItemProps({
                      index,
                      key: row.key,
                      onActivate: open.onOpen,
                    })
                  : undefined
              }
              row={row}
            />
          );
        })}
        {rows.length === 0 ? (
          <MiniAppTableEmptyRow colSpan={columns.length}>
            {params.emptyMessage}
          </MiniAppTableEmptyRow>
        ) : null}
        {rows.length > rowLimit ? (
          <MiniAppTableEmptyRow colSpan={columns.length}>
            <MiniAppButton
              onClick={() => setRowLimit((limit) => limit + OUTGOING_ROW_LIMIT)}
              variant="ghost"
            >
              {EXPLORER_LABELS.outgoingShowMoreAction}
            </MiniAppButton>
          </MiniAppTableEmptyRow>
        ) : null}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
