import type { PendingWriteQueueItem } from "@tearleads/client-sdk";
import { Menu, MenuItem, type MenuPosition } from "@tearleads/windowing";
import { type MouseEvent, useCallback, useState } from "react";
import {
  ArrowsClockwiseIcon,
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
// Copy puts the entry's ids, status, and errors on the clipboard for a bug
// report.
export function WriteQueueRowActionsCell(params: {
  entryName: string;
  onCancelMove?: (() => void) | null | undefined;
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
          <MenuItem
            icon={InfoIcon}
            label={EXPLORER_LABELS.writeQueueEntryInfoAction}
            onClick={() => {
              closeMenu();
              params.onOpenEntryInfo();
            }}
          />
          {params.onRetry ? (
            <MenuItem
              icon={ArrowsClockwiseIcon}
              label={EXPLORER_LABELS.writeQueueRetryAction}
              onClick={() => {
                closeMenu();
                params.onRetry?.();
              }}
            />
          ) : null}
          {params.onCancelMove ? (
            <MenuItem
              icon={ProhibitIcon}
              label={EXPLORER_LABELS.writeQueueCancelMoveAction}
              onClick={() => {
                closeMenu();
                params.onCancelMove?.();
              }}
            />
          ) : null}
          <MenuItem
            icon={ClipboardIcon}
            label={EXPLORER_LABELS.writeQueueCopyAction}
            onClick={() => {
              closeMenu();
              params.onCopy();
            }}
          />
          {params.onDiscard ? (
            <MenuItem
              icon={CloudArrowDownIcon}
              label={EXPLORER_LABELS.writeQueueDiscardAction}
              onClick={() => {
                closeMenu();
                params.onDiscard?.();
              }}
            />
          ) : null}
          {params.onDiscardLocalCopy ? (
            <MenuItem
              icon={TrashIcon}
              label={EXPLORER_LABELS.writeQueueDiscardLocalCopyAction}
              onClick={() => {
                closeMenu();
                params.onDiscardLocalCopy?.();
              }}
            />
          ) : null}
          {params.onDiscardBlockedFolder ? (
            <MenuItem
              icon={TrashIcon}
              label={EXPLORER_LABELS.writeQueueDiscardBlockedFolderAction}
              onClick={() => {
                closeMenu();
                params.onDiscardBlockedFolder?.();
              }}
            />
          ) : null}
        </Menu>
      ) : null}
    </MiniAppTableCell>
  );
}

export interface WriteQueueEntryDetailActions {
  readonly cancelMove?: ((item: PendingWriteQueueItem) => void) | undefined;
  readonly canDiscardRecoveryObjects?: boolean | undefined;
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

function buildNonDestructiveEntryActions(params: {
  actions: WriteQueueEntryDetailActions;
  caps: WriteQueueEntryCapabilities;
  containerNamesById: ReadonlyMap<string, string>;
  item: PendingWriteQueueItem;
}): ReadonlyArray<EntryActionDescriptor> {
  const { actions, caps, containerNamesById, item } = params;
  const list: EntryActionDescriptor[] = [];
  if (caps.canRetry && actions.retryPendingWrites) {
    list.push({
      id: "retry",
      label: EXPLORER_LABELS.writeQueueRetryAction,
      onClick: () => actions.retryPendingWrites?.(item),
    });
  }
  const openAction = resolveEntryOpenAction({
    actions,
    containerNamesById,
    item,
  });
  if (openAction) list.push(openAction);
  if (caps.canEnableTwoFactor && actions.openTwoFactor) {
    list.push({
      id: "2fa",
      label: EXPLORER_LABELS.writeQueueEnableTwoFactorAction,
      onClick: actions.openTwoFactor,
    });
  }
  if (caps.canOpenBilling && actions.openBilling) {
    list.push({
      id: "billing",
      label: EXPLORER_LABELS.writeQueueOpenBillingAction,
      onClick: actions.openBilling,
    });
  }
  if (
    (caps.canCancelDocumentMove || caps.canCancelContainerMove) &&
    actions.cancelMove
  ) {
    list.push({
      id: "cancel-move",
      label: EXPLORER_LABELS.writeQueueCancelMoveAction,
      onClick: () => actions.cancelMove?.(item),
    });
  }
  if (caps.canSaveCopy && actions.openCopyDocumentModal) {
    list.push({
      id: "save-copy",
      label: EXPLORER_LABELS.writeQueueSaveCopyAction,
      onClick: () => actions.openCopyDocumentModal?.(item.localId),
    });
  }
  return list;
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
