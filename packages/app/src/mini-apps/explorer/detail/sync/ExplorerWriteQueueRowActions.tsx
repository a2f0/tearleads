import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import { Menu, MenuItem, type MenuPosition } from "@tearleads/windowing";
import { type MouseEvent, useCallback, useState } from "react";
import {
  ArrowsClockwiseIcon,
  CheckCircleIcon,
  ClipboardIcon,
  CloudArrowDownIcon,
  InfoIcon,
  ProhibitIcon,
  TrashIcon,
} from "../../../../components/icons/themedIcons";
import { useClipboardCopy } from "../../../../components/mini-app/controls/MiniAppButton";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppInfoSection,
} from "../../../../components/mini-app/MiniAppLayout";
import {
  MiniAppRowActionsButton,
  MiniAppTableCell,
} from "../../../../components/mini-app/MiniAppTable";
import { EXPLORER_ORPHANED_DOCUMENTS_ID } from "../../../../stores/explorer/orphanedDocuments";
import { EXPLORER_LABELS } from "../../labels";
import {
  resolveWriteQueueEntryCapabilities,
  type WriteQueueEntryCapabilities,
} from "../../shared/syncAttentionPresentation";
import { getWriteQueueEntryClipboardText } from "./writeQueueEntryClipboardText";

// A queued entry's overflow ("kebab") menu. Entry info drills into the
// write-queue entry detail — a diagnostics view that surfaces why the change is
// still queued. Kept separate from the row's primary tap (which opens the
// object) so inspecting a stuck write never navigates away to the document.
interface RowMenuEntry {
  readonly icon: typeof InfoIcon;
  readonly key: string;
  readonly label: string;
  readonly onSelect: () => void;
}

function buildRowMenuEntries(params: {
  onCancelMove?: (() => void) | null | undefined;
  onConfirmHeldPlace?: (() => void) | null | undefined;
  onCopy: () => void;
  onDiscard: (() => void) | null;
  onDiscardBlockedFolder?: (() => void) | null | undefined;
  onDiscardLocalCopy?: (() => void) | null | undefined;
  onOpenEntryInfo: () => void;
  onRetry: (() => void) | null;
}): ReadonlyArray<RowMenuEntry> {
  const defs: ReadonlyArray<
    readonly [typeof InfoIcon, string, string, (() => void) | null | undefined]
  > = [
    [
      InfoIcon,
      "info",
      EXPLORER_LABELS.writeQueueEntryInfoAction,
      params.onOpenEntryInfo,
    ],
    [
      ArrowsClockwiseIcon,
      "retry",
      EXPLORER_LABELS.writeQueueRetryAction,
      params.onRetry,
    ],
    [
      CheckCircleIcon,
      "confirm-held-place",
      EXPLORER_LABELS.writeQueueConfirmPlaceAction,
      params.onConfirmHeldPlace,
    ],
    [
      ProhibitIcon,
      "cancel-move",
      EXPLORER_LABELS.writeQueueCancelMoveAction,
      params.onCancelMove,
    ],
    [
      ClipboardIcon,
      "copy",
      EXPLORER_LABELS.writeQueueCopyAction,
      params.onCopy,
    ],
    [
      CloudArrowDownIcon,
      "discard",
      EXPLORER_LABELS.writeQueueDiscardAction,
      params.onDiscard,
    ],
    [
      TrashIcon,
      "discard-local-copy",
      EXPLORER_LABELS.writeQueueDiscardLocalCopyAction,
      params.onDiscardLocalCopy,
    ],
    [
      TrashIcon,
      "discard-blocked-folder",
      EXPLORER_LABELS.writeQueueDiscardBlockedFolderAction,
      params.onDiscardBlockedFolder,
    ],
  ];
  const entries: RowMenuEntry[] = [];
  for (const [icon, key, label, onSelect] of defs) {
    if (onSelect) entries.push({ icon, key, label, onSelect });
  }
  return entries;
}

// Copy puts the entry's ids, status, and errors on the clipboard for a bug
// report.
export function WriteQueueRowActionsCell(params: {
  entryName: string;
  onCancelMove?: (() => void) | null | undefined;
  onConfirmHeldPlace?: (() => void) | null | undefined;
  onCopy: () => void;
  onDiscard: (() => void) | null;
  onDiscardBlockedFolder?: (() => void) | null | undefined;
  onDiscardLocalCopy?: (() => void) | null | undefined;
  onOpenEntryInfo: () => void;
  onRetry: (() => void) | null;
}) {
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const closeMenu = useCallback(() => setMenuPosition(null), []);
  const toggleMenu = useCallback((event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    setMenuPosition((current) => {
      if (current !== null) {
        return null;
      }
      // Anchor to the button's box (not the pointer) so keyboard activation,
      // which reports 0,0 client coordinates, still opens the menu under it.
      const rect = event.currentTarget.getBoundingClientRect();
      return { x: rect.left, y: rect.bottom };
    });
  }, []);
  // Name the entry in the trigger so a screen reader reading a column of
  // otherwise-identical kebabs can tell which row's actions each one opens.
  const label = `${EXPLORER_LABELS.writeQueueRowActionsLabel}: ${params.entryName}`;
  const entries = menuPosition ? buildRowMenuEntries(params) : [];

  return (
    <MiniAppTableCell className="mini-app-row-actions-cell">
      <MiniAppRowActionsButton
        aria-expanded={menuPosition !== null}
        aria-label={label}
        onClick={toggleMenu}
        // Keep the trigger's mousedown from reaching the Menu's document-level
        // outside-click handler, so re-clicking the trigger can toggle it shut.
        onMouseDown={(event) => event.stopPropagation()}
        title={label}
      />
      {menuPosition ? (
        <Menu direction="down" onClose={closeMenu} position={menuPosition}>
          {entries.map((entry) => (
            <MenuItem
              icon={entry.icon}
              key={entry.key}
              label={entry.label}
              onClick={() => {
                closeMenu();
                entry.onSelect();
              }}
            />
          ))}
        </Menu>
      ) : null}
    </MiniAppTableCell>
  );
}

export interface WriteQueueEntryDetailActions {
  readonly cancelMove?: ((item: PendingWriteQueueItem) => void) | undefined;
  readonly canDiscardRecoveryObjects?: boolean | undefined;
  readonly confirmHeldPlace?:
    | ((item: PendingWriteQueueItem) => void)
    | undefined;
  readonly openBilling?: (() => void) | undefined;
  readonly openContainerInfoRoute?: ((containerId: string) => void) | undefined;
  readonly openCopyDocumentModal?: ((localId: string) => void) | undefined;
  readonly openDocument?:
    | ((localId: string, containerId: string) => void)
    | undefined;
  readonly openRecovery?: (() => void) | undefined;
  readonly openTwoFactor?: (() => void) | undefined;
  readonly requestDiscard?:
    | ((
        item: PendingWriteQueueItem,
        mode: "local-edits" | "local-copy" | "blocked-folder",
      ) => void)
    | undefined;
  readonly retryPendingWrites?:
    | ((item: PendingWriteQueueItem) => void)
    | undefined;
}

interface EntryActionDescriptor {
  readonly id: string;
  readonly label: string;
  readonly onClick: () => void;
  readonly variant?: "danger" | "ghost" | undefined;
}

function resolveEntryOpenAction(params: {
  actions: WriteQueueEntryDetailActions;
  containerNamesById: ReadonlyMap<string, string>;
  item: PendingWriteQueueItem;
}): EntryActionDescriptor | null {
  const { actions, containerNamesById, item } = params;
  if (item.objectKind === "document" && actions.openDocument) {
    return {
      id: "open",
      label:
        item.containerId === null
          ? EXPLORER_LABELS.writeQueueOpenInRecoveryAction
          : EXPLORER_LABELS.writeQueueOpenObjectAction,
      onClick: () =>
        actions.openDocument?.(
          item.localId,
          item.containerId ?? EXPLORER_ORPHANED_DOCUMENTS_ID,
        ),
    };
  }
  if (item.objectKind !== "container") return null;
  if (!containerNamesById.has(item.localId) && actions.openRecovery) {
    return {
      id: "open",
      label: EXPLORER_LABELS.writeQueueOpenInRecoveryAction,
      onClick: () => actions.openRecovery?.(),
    };
  }
  if (actions.openContainerInfoRoute) {
    return {
      id: "open",
      label: EXPLORER_LABELS.writeQueueOpenObjectAction,
      onClick: () => actions.openContainerInfoRoute?.(item.localId),
    };
  }
  return null;
}

function buildDiscardEntryActions(
  actions: WriteQueueEntryDetailActions,
  caps: WriteQueueEntryCapabilities,
  item: PendingWriteQueueItem,
): ReadonlyArray<EntryActionDescriptor> {
  const requestDiscard = actions.requestDiscard;
  if (!requestDiscard) return [];
  const list: EntryActionDescriptor[] = [];
  if (caps.canDiscardLocalEdits) {
    list.push({
      id: "discard-edits",
      label: EXPLORER_LABELS.writeQueueDiscardAction,
      onClick: () => requestDiscard(item, "local-edits"),
      variant: "danger",
    });
  }
  if (caps.canDiscardLocalCopy && actions.canDiscardRecoveryObjects) {
    list.push({
      id: "discard-copy",
      label: EXPLORER_LABELS.writeQueueDiscardLocalCopyAction,
      onClick: () => requestDiscard(item, "local-copy"),
      variant: "danger",
    });
  }
  if (
    caps.canDiscardBlockedContainerCreate &&
    actions.canDiscardRecoveryObjects
  ) {
    list.push({
      id: "discard-folder",
      label: EXPLORER_LABELS.writeQueueDiscardBlockedFolderAction,
      onClick: () => requestDiscard(item, "blocked-folder"),
      variant: "danger",
    });
  }
  return list;
}

function maybeEntryAction(
  enabled: boolean,
  id: string,
  label: string,
  onClick: (() => void) | undefined,
): EntryActionDescriptor | null {
  return enabled && onClick ? { id, label, onClick } : null;
}

function buildNonDestructiveEntryActions(params: {
  actions: WriteQueueEntryDetailActions;
  caps: WriteQueueEntryCapabilities;
  containerNamesById: ReadonlyMap<string, string>;
  item: PendingWriteQueueItem;
}): ReadonlyArray<EntryActionDescriptor> {
  const { actions, caps, containerNamesById, item } = params;
  const canCancelMove =
    caps.canCancelDocumentMove || caps.canCancelContainerMove;
  const candidates: ReadonlyArray<EntryActionDescriptor | null> = [
    maybeEntryAction(
      caps.canConfirmHeldPlace,
      "confirm-held-place",
      EXPLORER_LABELS.writeQueueConfirmPlaceAction,
      actions.confirmHeldPlace
        ? () => actions.confirmHeldPlace?.(item)
        : undefined,
    ),
    maybeEntryAction(
      caps.canRetry,
      "retry",
      EXPLORER_LABELS.writeQueueRetryAction,
      actions.retryPendingWrites
        ? () => actions.retryPendingWrites?.(item)
        : undefined,
    ),
    resolveEntryOpenAction({ actions, containerNamesById, item }),
    maybeEntryAction(
      caps.canEnableTwoFactor,
      "2fa",
      EXPLORER_LABELS.writeQueueEnableTwoFactorAction,
      actions.openTwoFactor,
    ),
    maybeEntryAction(
      caps.canOpenBilling,
      "billing",
      EXPLORER_LABELS.writeQueueOpenBillingAction,
      actions.openBilling,
    ),
    maybeEntryAction(
      canCancelMove,
      "cancel-move",
      EXPLORER_LABELS.writeQueueCancelMoveAction,
      actions.cancelMove ? () => actions.cancelMove?.(item) : undefined,
    ),
    maybeEntryAction(
      caps.canSaveCopy,
      "save-copy",
      EXPLORER_LABELS.writeQueueSaveCopyAction,
      actions.openCopyDocumentModal
        ? () => actions.openCopyDocumentModal?.(item.localId)
        : undefined,
    ),
  ];
  return candidates.filter(
    (entry): entry is EntryActionDescriptor => entry !== null,
  );
}

export function ExplorerWriteQueueEntryActionsSection(params: {
  actions?: WriteQueueEntryDetailActions | undefined;
  billingBlocked: boolean;
  containerNamesById: ReadonlyMap<string, string>;
  item: PendingWriteQueueItem;
}) {
  const { actions, billingBlocked, containerNamesById, item } = params;
  const { copy } = useClipboardCopy();
  if (!actions) return null;
  const caps = resolveWriteQueueEntryCapabilities({ billingBlocked, item });
  const descriptors: ReadonlyArray<EntryActionDescriptor> = [
    ...buildNonDestructiveEntryActions({
      actions,
      caps,
      containerNamesById,
      item,
    }),
    ...buildDiscardEntryActions(actions, caps, item),
    {
      id: "copy-diagnostics",
      label: EXPLORER_LABELS.writeQueueCopyDiagnosticsAction,
      onClick: () =>
        copy(getWriteQueueEntryClipboardText({ billingBlocked, item })),
      variant: "ghost",
    },
  ];

  return (
    <MiniAppInfoSection heading={EXPLORER_LABELS.writeQueueEntryActionsHeading}>
      <MiniAppActions>
        {descriptors.map((action) => (
          <MiniAppButton
            key={action.id}
            onClick={action.onClick}
            variant={action.variant}
          >
            {action.label}
          </MiniAppButton>
        ))}
      </MiniAppActions>
    </MiniAppInfoSection>
  );
}
