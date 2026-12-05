import { focusSiblingPane } from "@tearleads/windowing";
import {
  type MouseEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
} from "react";
import { WarningCircleIcon } from "../../../components/icons/themedIcons";
import { useKeyboardListNavigation } from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppRow,
  MiniAppRowButton,
  MiniAppRowText,
} from "../../../components/mini-app/rows/MiniAppRow";
import { MiniAppVirtualBlockSpacer } from "../../../components/mini-app/virtual/MiniAppVirtual";
import { useTouchRowHeight } from "../../../navigation/useTouchRowHeight";
import { isExplorerOrphanedDocumentsId } from "../../../stores/explorer/orphanedDocuments";
import { getContainerIcon } from "../../shared/containers/containerIcons";
import type { ExplorerSidebarVirtualRow } from "./ExplorerSidebarRows";
import {
  EXPLORER_SIDEBAR_ROW_HEIGHT,
  type ExplorerTreeEntry,
} from "./explorerTreeModel";
import "../../../components/mini-app/item-view/MiniAppItemView.css";

export interface ExplorerSidebarRowProps {
  activeContainerId: string | null;
  onContextMenu: (event: MouseEvent<HTMLElement>, id: string) => void;
  onSelectContainer: (id: string) => void;
  onToggleCollapsed: (id: string) => void;
  recoveryCount?: number | undefined;
  selectedId: string | null;
}

function getExplorerSidebarRowStyle(depth: number): {
  paddingLeft: string;
} {
  return {
    paddingLeft: `calc(var(--padding) / 2 + (var(--padding) * ${depth}))`,
  };
}

function getSidebarRowKey(row: ExplorerSidebarVirtualRow): string {
  return row.key;
}

function isSidebarRowFocusable(row: ExplorerSidebarVirtualRow): boolean {
  return row.kind === "container";
}

function ExplorerTreeContainerIcon(props: {
  icon: string | null | undefined;
  isOpen: boolean;
  isRecoveryRow: boolean;
}) {
  if (props.isRecoveryRow) {
    return (
      <WarningCircleIcon
        aria-hidden="true"
        className="mini-app-item-icon mini-app-item-icon--inline explorer-recovery-icon"
        data-icon="warning-circle"
        focusable="false"
        size={16}
        weight="fill"
      />
    );
  }
  const folderIcon = getContainerIcon({
    icon: props.icon,
    isOpen: props.isOpen,
  });
  const FolderGlyph = folderIcon.Component;
  return (
    <FolderGlyph
      aria-hidden="true"
      className="mini-app-item-icon mini-app-item-icon--inline explorer-folder-icon"
      data-container-icon={folderIcon.containerIcon ?? undefined}
      data-icon={folderIcon.name}
      focusable="false"
      size={16}
      weight="regular"
    />
  );
}

function ExplorerSidebarNodeToggle(props: {
  hasChildren: boolean;
  isCollapsed: boolean;
  onToggle: () => void;
}) {
  if (!props.hasChildren) {
    return <span className="explorer-node-spacer" aria-hidden="true" />;
  }
  return (
    <button
      type="button"
      className="explorer-node-toggle"
      aria-label={props.isCollapsed ? "Expand container" : "Collapse container"}
      aria-expanded={!props.isCollapsed}
      tabIndex={-1}
      onClick={props.onToggle}
    >
      <span
        className={
          "explorer-node-icon" +
          (!props.isCollapsed ? " explorer-node-icon--expanded" : "")
        }
      >
        {"▶"}
      </span>
    </button>
  );
}

function ExplorerTreeContainerRow(
  props: ExplorerSidebarRowProps & {
    depth: number;
    entry: ExplorerTreeEntry;
    isCollapsed: boolean;
    keyboardProps: {
      "data-keyboard-item-index": number;
      "data-keyboard-item-key": string;
      onFocus: () => void;
      onKeyDown: (event: ReactKeyboardEvent<HTMLElement>) => void;
      tabIndex: number;
    };
  },
) {
  const {
    depth,
    entry,
    isCollapsed,
    keyboardProps,
    onContextMenu,
    onSelectContainer,
    onToggleCollapsed,
    selectedId,
  } = props;
  const hasChildren = entry.children.length > 0;
  const isRecoveryRow = isExplorerOrphanedDocumentsId(entry.node.id);
  const isSelected = selectedId === entry.node.id;
  const isOpen =
    !isCollapsed &&
    (isSelected || props.activeContainerId === entry.node.id || hasChildren);
  const recoveryCount = props.recoveryCount ?? 0;

  return (
    <div
      className="explorer-sidebar-row"
      style={getExplorerSidebarRowStyle(depth)}
    >
      <ExplorerSidebarNodeToggle
        hasChildren={hasChildren}
        isCollapsed={isCollapsed}
        onToggle={() => onToggleCollapsed(entry.node.id)}
      />
      <MiniAppRowButton
        {...keyboardProps}
        aria-expanded={hasChildren ? !isCollapsed : undefined}
        className="explorer-sidebar-item"
        onClick={() => onSelectContainer(entry.node.id)}
        onContextMenu={(event) => {
          if (isRecoveryRow) {
            event.preventDefault();
            return;
          }
          onContextMenu(event, entry.node.id);
        }}
        selected={isSelected}
      >
        <ExplorerTreeContainerIcon
          icon={entry.node.icon}
          isOpen={isOpen}
          isRecoveryRow={isRecoveryRow}
        />
        <MiniAppRowText>{entry.node.name}</MiniAppRowText>
        {isRecoveryRow && recoveryCount > 0 ? (
          <span
            className="explorer-sidebar-badge"
            title={`${recoveryCount} recovery ${recoveryCount === 1 ? "item" : "items"}`}
          >
            {recoveryCount}
          </span>
        ) : null}
      </MiniAppRowButton>
    </div>
  );
}

function ExplorerSidebarSectionLabelRow(props: { label: string }) {
  return (
    <div className="explorer-sidebar-row explorer-sidebar-row--section">
      <MiniAppRow
        className="explorer-sidebar-section-label"
        header
        role="heading"
        aria-level={2}
      >
        <MiniAppRowText truncate={false}>{props.label}</MiniAppRowText>
      </MiniAppRow>
    </div>
  );
}

type ExplorerContainerRow = Extract<
  ExplorerSidebarVirtualRow,
  { kind: "container" }
>;

function handleTreeArrowRight(params: {
  allRows: ReadonlyArray<ExplorerSidebarVirtualRow>;
  event: ReactKeyboardEvent<HTMLElement>;
  focusIndex: (index: number, key?: string | null) => void;
  globalIndex: number;
  onToggleCollapsed: (id: string) => void;
  row: ExplorerContainerRow;
}): boolean {
  const { allRows, event, focusIndex, globalIndex, onToggleCollapsed, row } =
    params;
  if (row.entry.children.length === 0) {
    if (focusSiblingPane(event.currentTarget, "content")) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  if (row.isCollapsed) {
    onToggleCollapsed(row.entry.node.id);
    return true;
  }
  const nextRow = allRows[globalIndex + 1];
  if (nextRow?.kind === "container") {
    focusIndex(globalIndex + 1, nextRow.key);
  }
  return true;
}

function handleTreeArrowLeft(params: {
  allRows: ReadonlyArray<ExplorerSidebarVirtualRow>;
  event: ReactKeyboardEvent<HTMLElement>;
  focusIndex: (index: number, key?: string | null) => void;
  onToggleCollapsed: (id: string) => void;
  row: ExplorerContainerRow;
}): boolean {
  const { allRows, event, focusIndex, onToggleCollapsed, row } = params;
  if (row.entry.children.length > 0 && !row.isCollapsed) {
    event.preventDefault();
    event.stopPropagation();
    onToggleCollapsed(row.entry.node.id);
    return true;
  }
  const parentId = row.entry.node.parentId;
  if (!parentId) {
    return false;
  }
  const parentKey = `container:${parentId}`;
  const parentIndex = allRows.findIndex(
    (candidate) => candidate.key === parentKey,
  );
  if (parentIndex < 0) {
    return false;
  }
  event.preventDefault();
  event.stopPropagation();
  focusIndex(parentIndex, parentKey);
  return true;
}

function dispatchTreeHorizontalKey(params: {
  allRows: ReadonlyArray<ExplorerSidebarVirtualRow>;
  event: ReactKeyboardEvent<HTMLElement>;
  focusIndex: (index: number, key?: string | null) => void;
  globalIndex: number;
  onToggleCollapsed: (id: string) => void;
  row: ExplorerContainerRow;
}): boolean {
  const { event } = params;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
    return false;
  }
  if (event.key === "ArrowRight") {
    return handleTreeArrowRight(params);
  }
  if (event.key === "ArrowLeft") {
    return handleTreeArrowLeft(params);
  }
  return false;
}

export function ExplorerSidebarVirtualTree(
  props: ExplorerSidebarRowProps & {
    allRows?: ReadonlyArray<ExplorerSidebarVirtualRow> | undefined;
    frame?: HTMLDivElement | null | undefined;
    offset: number;
    rowHeight?: number | undefined;
    rows: ReadonlyArray<ExplorerSidebarVirtualRow>;
    totalRows: number;
  },
) {
  const defaultRowHeight = useTouchRowHeight(EXPLORER_SIDEBAR_ROW_HEIGHT);
  const rowHeight = props.rowHeight ?? defaultRowHeight;
  const allRows = props.allRows ?? props.rows;
  const { frame = null, offset, onSelectContainer, onToggleCollapsed } = props;
  const activeContainerId = props.selectedId ?? props.activeContainerId;
  const keyboard = useKeyboardListNavigation({
    canFocusItem: isSidebarRowFocusable,
    defaultActiveKey: activeContainerId
      ? `container:${activeContainerId}`
      : null,
    frame,
    getItemKey: getSidebarRowKey,
    items: props.rows,
    offset,
    primary: true,
    rowHeight,
    stickyHeaderSelector: undefined,
    totalCount: props.totalRows,
  });

  const handleHorizontalKey = useCallback(
    (
      event: ReactKeyboardEvent<HTMLElement>,
      row: ExplorerContainerRow,
      globalIndex: number,
    ) =>
      dispatchTreeHorizontalKey({
        allRows,
        event,
        focusIndex: keyboard.focusIndex,
        globalIndex,
        onToggleCollapsed,
        row,
      }),
    [allRows, keyboard.focusIndex, onToggleCollapsed],
  );

  const topPadding = offset * rowHeight;
  const bottomPadding =
    Math.max(0, props.totalRows - offset - props.rows.length) * rowHeight;

  return (
    <div
      {...keyboard.containerProps}
      className="explorer-sidebar-virtual-space"
      ref={keyboard.setContainerNode}
    >
      {topPadding > 0 ? (
        <MiniAppVirtualBlockSpacer height={topPadding} />
      ) : null}
      {props.rows.map((row, localIndex) => {
        if (row.kind === "section-label") {
          return (
            <ExplorerSidebarSectionLabelRow key={row.key} label={row.label} />
          );
        }
        const globalIndex = offset + localIndex;
        return (
          <ExplorerTreeContainerRow
            key={row.key}
            {...props}
            depth={row.depth}
            entry={row.entry}
            isCollapsed={row.isCollapsed}
            keyboardProps={keyboard.getItemProps({
              index: globalIndex,
              key: row.key,
              onActivate: () => onSelectContainer(row.entry.node.id),
              onUnhandledKeyDown: (event) =>
                handleHorizontalKey(event, row, globalIndex),
            })}
          />
        );
      })}
      {bottomPadding > 0 ? (
        <MiniAppVirtualBlockSpacer height={bottomPadding} />
      ) : null}
    </div>
  );
}
