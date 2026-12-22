import type {
  DocumentSearchSort,
  DocumentSearchSortKey,
} from "@tearleads/client-sdk";
import { type ReactNode, useMemo } from "react";
import {
  getMiniAppTableSortAria,
  getVisibleMiniAppTableColumnIds,
  MINI_APP_TABLE_DATE_COLUMN_WIDTH,
  MiniAppColumnMenuButton,
  type MiniAppColumnMenuOption,
  type MiniAppTableColumn,
  MiniAppTableSortButton,
  MiniAppTableText,
  miniAppRowActionsColumn,
  useMiniAppColumnVisibility,
} from "../../../components/mini-app/MiniAppTable";
import { SearchCompactSortHeader } from "./SearchCompactSortHeader";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";

/** The columns after a result's name, each of which the column menu can hide. */
export type SearchDetailColumnId = "folder" | "type" | "modified" | "sync";

// Wide-layout order. The document name always leads and is not toggleable.
const DETAIL_COLUMN_IDS: ReadonlyArray<SearchDetailColumnId> = [
  "folder",
  "type",
  "modified",
  "sync",
];

// Column visibility is a device display preference, kept like Explorer's.
export const SEARCH_HIDDEN_COLUMNS_STORAGE_KEY =
  "tearleads.search:hidden-columns";

// Folder and Sync are hidden until the user opts in. A written value
// (including an empty list) always wins, so an explicit "show everything"
// choice survives.
const DEFAULT_HIDDEN_SEARCH_COLUMNS: ReadonlyArray<SearchDetailColumnId> = [
  "folder",
  "sync",
];

const DETAIL_COLUMN_LABELS: Readonly<Record<SearchDetailColumnId, string>> = {
  folder: SEARCH_RESULT_LABELS.folderColumn,
  modified: SEARCH_RESULT_LABELS.modifiedColumn,
  sync: SEARCH_RESULT_LABELS.syncColumn,
  type: SEARCH_RESULT_LABELS.typeColumn,
};

const COLUMN_MENU_OPTIONS: ReadonlyArray<
  MiniAppColumnMenuOption<SearchDetailColumnId>
> = DETAIL_COLUMN_IDS.map((id) => ({ id, label: DETAIL_COLUMN_LABELS[id] }));

function buildDetailColumn(
  id: SearchDetailColumnId,
  sortableHeader: (key: DocumentSearchSortKey, label: string) => ReactNode,
  sort: DocumentSearchSort,
): MiniAppTableColumn {
  switch (id) {
    case "folder":
      return {
        header: (
          <MiniAppTableText>
            {SEARCH_RESULT_LABELS.folderColumn}
          </MiniAppTableText>
        ),
        id,
        resizeLabel: SEARCH_RESULT_LABELS.folderColumn,
        width: "12rem",
      };
    case "type":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "type"),
        header: sortableHeader("type", SEARCH_RESULT_LABELS.typeColumn),
        id,
        resizeLabel: SEARCH_RESULT_LABELS.typeColumn,
        width: "8rem",
      };
    case "modified":
      return {
        ariaSort: getMiniAppTableSortAria(sort, "modified"),
        header: sortableHeader("modified", SEARCH_RESULT_LABELS.modifiedColumn),
        id,
        resizeLabel: SEARCH_RESULT_LABELS.modifiedColumn,
        width: MINI_APP_TABLE_DATE_COLUMN_WIDTH,
      };
    case "sync":
      // Fixed-width glyph column: takes no resizeLabel, matching the kebab,
      // and names itself only to assistive tech, as the kebab heading does.
      return {
        header: (
          <span className="mini-app-row-actions-heading">
            {SEARCH_RESULT_LABELS.syncColumn}
          </span>
        ),
        id,
        width: "2.5rem",
      };
  }
}

function buildSearchTableColumns(params: {
  readonly actions: MiniAppTableColumn;
  readonly compact: boolean;
  readonly detailColumnIds: ReadonlyArray<SearchDetailColumnId>;
  readonly matchCount: number | undefined;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly sort: DocumentSearchSort;
}): ReadonlyArray<MiniAppTableColumn> {
  const { actions, compact, detailColumnIds, onSort, sort } = params;
  if (compact) {
    return [
      {
        ariaSort: "none",
        header: (
          <SearchCompactSortHeader
            matchCount={params.matchCount}
            onSort={onSort}
            sort={sort}
          />
        ),
        id: "summary",
      },
      actions,
    ];
  }

  const sortableHeader = (key: DocumentSearchSortKey, label: string) => (
    <MiniAppTableSortButton
      activeDirection={sort.key === key ? sort.direction : null}
      label={label}
      onClick={() => onSort(key)}
    />
  );

  return [
    {
      ariaSort: getMiniAppTableSortAria(sort, "name"),
      header: sortableHeader("name", SEARCH_RESULT_LABELS.nameColumn),
      id: "name",
      // No width: the document column takes whatever the measured columns
      // leave, which is also what lets the reader resize them.
      minWidth: "14rem",
      resizeLabel: SEARCH_RESULT_LABELS.nameColumn,
    },
    ...detailColumnIds.map((id) => buildDetailColumn(id, sortableHeader, sort)),
    actions,
  ];
}

/**
 * The results table's columns, in the shape Explorer's item list takes: the
 * document name, the details the user has not hidden, and the kebab column,
 * whose heading carries the column menu. A folded list keeps its one summary
 * column and has no menu, as in Explorer.
 */
export function useSearchTableColumns(params: {
  readonly compact: boolean;
  /** Shown in a folded list's one heading; a wide table has no place for it. */
  readonly matchCount?: number | undefined;
  readonly onSort: (key: DocumentSearchSortKey) => void;
  readonly sort: DocumentSearchSort;
}): {
  readonly columns: ReadonlyArray<MiniAppTableColumn>;
  readonly detailColumnIds: ReadonlyArray<SearchDetailColumnId>;
} {
  const { compact, matchCount, onSort, sort } = params;
  const { hiddenColumns, toggleColumn } =
    useMiniAppColumnVisibility<SearchDetailColumnId>({
      defaultHiddenColumnIds: DEFAULT_HIDDEN_SEARCH_COLUMNS,
      storageKey: SEARCH_HIDDEN_COLUMNS_STORAGE_KEY,
      toggleableColumnIds: DETAIL_COLUMN_IDS,
    });
  const detailColumnIds = useMemo(
    () => getVisibleMiniAppTableColumnIds(DETAIL_COLUMN_IDS, hiddenColumns),
    [hiddenColumns],
  );
  const columns = useMemo(() => {
    const columnMenu = compact ? null : (
      <MiniAppColumnMenuButton
        ariaLabel={SEARCH_RESULT_LABELS.columnsMenuButton}
        hiddenColumns={hiddenColumns}
        options={COLUMN_MENU_OPTIONS}
        stateLabels={{
          off: SEARCH_RESULT_LABELS.columnsMenuStateOff,
          on: SEARCH_RESULT_LABELS.columnsMenuStateOn,
        }}
        toggleColumn={toggleColumn}
      />
    );
    // The kebab column is the table's trailing edge, so the column-menu button
    // rides in its header to stay flush right.
    const actions = miniAppRowActionsColumn(
      SEARCH_RESULT_LABELS.actionsColumn,
      columnMenu,
    );
    return buildSearchTableColumns({
      actions,
      compact,
      detailColumnIds,
      matchCount,
      onSort,
      sort,
    });
  }, [
    compact,
    detailColumnIds,
    hiddenColumns,
    matchCount,
    onSort,
    sort,
    toggleColumn,
  ]);

  return { columns, detailColumnIds };
}
