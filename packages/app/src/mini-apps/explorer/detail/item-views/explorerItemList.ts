import type {
  ContainerItemRow,
  ContainerItemSort,
  ContainerItemSortKey,
  ContainerNode,
} from "@tearleads/client-sdk";
import {
  KEYBOARD_PANE_ATTR,
  KEYBOARD_PANE_HOST_ATTR,
} from "@tearleads/windowing";
import {
  type DragEvent,
  type MouseEvent,
  useEffect,
  useEffectEvent,
} from "react";
import type { AvatarUrlById } from "../../../../document-types/shared/avatar/useAvatarUrls";
import { explorerDocumentRouteContainerId } from "../../../../stores/explorer/orphanedDocuments";
import { isFocusInPopup } from "../../../shared/popupFocus";
import { OPEN_SEARCH_FOCUS_WAIT_MS } from "../../../shared/search/useOpenSearchFocus";
import type { ExplorerContextMenuTarget } from "../../context-menu/ExplorerContextMenu";

// What the item list's views — the table's two row sizes and the grid — share:
// the props the detail pane hands every view, and the frame behavior each view
// gives its scroll frame.

export interface ExplorerItemListProps {
  avatarUrlByLocalId: AvatarUrlById;
  contextTarget: ExplorerContextMenuTarget | null;
  currentSigningFingerprint: string | null | undefined;
  currentSelfContactLocalId: string | null | undefined;
  currentUserId: string | null | undefined;
  dragActive: boolean;
  dragDisabled: boolean;
  emptyLabel: string;
  error: string | null;
  frame?: HTMLDivElement | null | undefined;
  frameRef: (frame: HTMLDivElement | null) => void;
  handleDragEnter: (event: DragEvent<HTMLElement>) => void;
  handleDragLeave: (event: DragEvent<HTMLElement>) => void;
  handleDragOver: (event: DragEvent<HTMLElement>) => void;
  handleDrop: (event: DragEvent<HTMLElement>) => void;
  isImporting: boolean;
  isLoading: boolean;
  listAutoFocusOriginFocus?: Element | null | undefined;
  onFocusSearch?: (() => boolean) | undefined;
  onOpenContainer?: ((containerId: string) => void) | undefined;
  online: boolean;
  onBlankContextMenu:
    | ((event: MouseEvent<HTMLElement>, containerId: string) => void)
    | undefined;
  onItemContextMenu: (
    event: MouseEvent<HTMLElement>,
    row: ContainerItemRow,
  ) => void;
  onSort: (key: ContainerItemSortKey) => void;
  resetKey?: string | undefined;
  rows: ReadonlyArray<ContainerItemRow>;
  // The pitch the detail pane's window math used: a table row, or a line of
  // grid tiles.
  rowHeight: number;
  rowOffset: number;
  selectedNode: ContainerNode;
  selectDocumentProjection: (documentId: string, containerId: string) => void;
  setSelectedId: (id: string | null) => void;
  shouldAutoFocusList?: boolean | undefined;
  onAutoFocusListConsumed?: (() => void) | undefined;
  sort: ContainerItemSort;
  totalCount: number;
}

// Opening an item: containers become the pane's selection, documents route to
// their projection. Shared by every view's open control — the table's name
// button and row-wide click target (see `onActivate` on MiniAppTableRow), and a
// grid tile — so all of them do exactly the same thing.
export function openExplorerItem(
  ctx: Pick<
    ExplorerItemListProps,
    "onOpenContainer" | "selectDocumentProjection" | "setSelectedId"
  > & { row: ContainerItemRow },
): void {
  const { row } = ctx;
  if (row.itemKind === "container") {
    ctx.onOpenContainer?.(row.id);
    ctx.setSelectedId(row.id);
    return;
  }

  ctx.selectDocumentProjection(
    row.localId,
    explorerDocumentRouteContainerId(row.containerId),
  );
}

export function getExplorerContainerItemRowKey(row: ContainerItemRow): string {
  return row.itemKind === "container"
    ? `container:${row.id}`
    : `document:${row.localId}:${row.containerId}`;
}

// The item right-clicked into the context menu stays highlighted while the
// menu is open: opening the menu does not move the selection (that would
// navigate the pane away), so without this the user loses track of which item
// the menu acts on.
export function isExplorerContainerItemContextTarget(
  row: ContainerItemRow,
  contextTarget: ExplorerContextMenuTarget | null,
): boolean {
  if (!contextTarget) {
    return false;
  }

  if (row.itemKind === "container") {
    return (
      contextTarget.kind === "container" && contextTarget.containerId === row.id
    );
  }

  return (
    contextTarget.kind === "document" &&
    contextTarget.localId === row.localId &&
    contextTarget.containerId ===
      explorerDocumentRouteContainerId(row.containerId)
  );
}

/**
 * What a view shows in place of items: the load, a failure, or an empty
 * container. Null while items are on screen, or while a window past the
 * loaded ones is still on its way.
 */
export function getExplorerItemListStatus(
  params: Pick<
    ExplorerItemListProps,
    "emptyLabel" | "error" | "isLoading" | "rows" | "totalCount"
  >,
): string | null {
  if (params.rows.length > 0) {
    return null;
  }
  if (params.isLoading) {
    return "Loading...";
  }
  if (params.error) {
    return params.error;
  }
  return params.totalCount === 0 ? params.emptyLabel : null;
}

// A right-click on the frame's empty space opens the container's own menu;
// one on an item, a control, or the column headings belongs to that target.
function isExplorerItemListBlankContextTarget(
  target: EventTarget | null,
): boolean {
  return (
    target instanceof Element &&
    !target.closest(
      "button, a, input, select, textarea, th, thead, .explorer-item-table-row, .mini-app-item-grid-header",
    )
  );
}

/** The scroll frame's file-drop and blank-space context-menu handlers. */
export function getExplorerItemListFrameHandlers(
  params: Pick<
    ExplorerItemListProps,
    | "dragDisabled"
    | "handleDragEnter"
    | "handleDragLeave"
    | "handleDragOver"
    | "handleDrop"
    | "onBlankContextMenu"
    | "selectedNode"
  >,
) {
  const { dragDisabled, onBlankContextMenu, selectedNode } = params;
  return {
    onContextMenu: (event: MouseEvent<HTMLDivElement>) => {
      if (!isExplorerItemListBlankContextTarget(event.target)) {
        return;
      }

      event.preventDefault();
      onBlankContextMenu?.(event, selectedNode.id);
    },
    onDragEnter: dragDisabled ? undefined : params.handleDragEnter,
    onDragLeave: dragDisabled ? undefined : params.handleDragLeave,
    onDragOver: dragDisabled ? undefined : params.handleDragOver,
    onDrop: dragDisabled ? undefined : params.handleDrop,
  };
}

function isElementHidden(element: HTMLElement): boolean {
  if (typeof element.checkVisibility === "function") {
    return !element.checkVisibility({ visibilityProperty: true });
  }
  const view = element.ownerDocument.defaultView;
  return view?.getComputedStyle(element).visibility === "hidden";
}

function shouldAbortExplorerAutoFocus(params: {
  anchor: HTMLElement | null | undefined;
  host: HTMLElement | null;
  originFocus: Element | null;
}): boolean {
  const { anchor, host, originFocus } = params;
  const doc = anchor?.ownerDocument ?? document;
  const active = doc.activeElement;
  if (!(active instanceof HTMLElement) || active === doc.body) {
    return false;
  }
  if (isFocusInPopup(doc)) {
    return true;
  }
  // Allow moving focus from Explorer's newly focused window root or from the
  // element that initiated the navigation (such as a Search result in another
  // window, or a sidebar item before a right-pane mouse click on Safari).
  if (active === host || (originFocus !== null && active === originFocus)) {
    return false;
  }
  const contentPane =
    anchor?.closest(`[${KEYBOARD_PANE_ATTR}="content"]`) ?? null;
  return contentPane !== null && !contentPane.contains(active);
}

/**
 * One-shot focus handoff when opening a folder from the content pane (by mouse
 * or keyboard) or from another mini-app over the bus: waits until loading
 * completes (and a newly opened window finishes laying out), consumes the
 * request, and focuses the first item (or the scroll frame when empty) unless
 * focus moved to a dialog, popup menu, or another pane while loading.
 */
export function useExplorerItemAutoFocus(params: {
  focusIndex: (index: number) => void;
  frame: HTMLElement | null | undefined;
  getContainerNode?: (() => HTMLElement | null) | undefined;
  isLoading: boolean;
  onAutoFocusListConsumed?: (() => void) | undefined;
  originFocus?: Element | null | undefined;
  rowCount: number;
  rowOffset: number;
  shouldAutoFocusList?: boolean | undefined;
}): void {
  const {
    focusIndex,
    frame,
    getContainerNode,
    isLoading,
    onAutoFocusListConsumed,
    originFocus = null,
    rowCount,
    rowOffset,
    shouldAutoFocusList,
  } = params;
  const consume = useEffectEvent(() => onAutoFocusListConsumed?.());
  const focusList = useEffectEvent((anchor: HTMLElement | null) => {
    if (rowCount > 0) {
      focusIndex(rowOffset);
    } else {
      const fallbackFrame =
        frame ?? anchor?.closest<HTMLElement>("[tabindex]") ?? null;
      fallbackFrame?.focus({ preventScroll: true });
    }
  });

  useEffect(() => {
    if (!shouldAutoFocusList || isLoading) {
      return undefined;
    }
    const anchor = frame ?? getContainerNode?.() ?? null;
    const host =
      anchor?.closest<HTMLElement>(`[${KEYBOARD_PANE_HOST_ATTR}="true"]`) ??
      null;

    // A newly opened window lays out while `visibility: hidden`, and browsers
    // ignore focus moved into hidden subtrees. Wait for the window to take
    // focus once shown.
    if (host && isElementHidden(host)) {
      if (!host.hasAttribute("tabindex")) {
        consume();
        return undefined;
      }
      const targetHost = host;
      const settle = () => {
        targetHost.removeEventListener("focus", takeWindowFocus);
        window.clearTimeout(timer);
        consume();
      };
      function takeWindowFocus(event: FocusEvent) {
        if (event.target !== targetHost) {
          return;
        }
        if (!isFocusInPopup(targetHost.ownerDocument)) {
          focusList(anchor);
        }
        settle();
      }
      targetHost.addEventListener("focus", takeWindowFocus);
      const timer = window.setTimeout(settle, OPEN_SEARCH_FOCUS_WAIT_MS);
      return () => {
        targetHost.removeEventListener("focus", takeWindowFocus);
        window.clearTimeout(timer);
      };
    }

    consume();
    if (shouldAbortExplorerAutoFocus({ anchor, host, originFocus })) {
      return undefined;
    }
    focusList(anchor);
    return undefined;
  }, [frame, getContainerNode, isLoading, originFocus, shouldAutoFocusList]);
}
