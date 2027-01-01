import { type ReactNode, useMemo } from "react";
import {
  addMiniAppTableHeaderAction,
  getVisibleMiniAppTableColumnIds,
  MiniAppColumnMenuButton,
  type MiniAppColumnMenuOption,
  MiniAppCompactTableHeader,
  type MiniAppTableColumn,
  miniAppRowActionsColumn,
  useMiniAppColumnVisibility,
} from "../../../components/mini-app/MiniAppTable";
import { ORG_MANAGER_LABELS } from "../labels";

/** A data column. Its heading also names it in the column menu and folded rows. */
export type OrgManagerDataColumn<ColumnId extends string> =
  MiniAppTableColumn & { readonly header: string; readonly id: ColumnId };

export interface OrgManagerTableColumnsConfig<ColumnId extends string> {
  // Trailing action column appended when the table has no row context menu
  // (the row actions kebab replaces it when one is wired).
  actionColumn?: MiniAppTableColumn;
  allColumnIds: ReadonlyArray<ColumnId>;
  // Explicit compact summary lines; defaults to first-visible / rest.
  compactPrimaryColumnIds?: ReadonlyArray<ColumnId>;
  compactSecondaryColumnIds?: ReadonlyArray<ColumnId>;
  dataColumns: ReadonlyArray<OrgManagerDataColumn<ColumnId>>;
  menuOptions: ReadonlyArray<MiniAppColumnMenuOption<ColumnId>>;
  storageKey: string;
  toggleableColumnIds: ReadonlyArray<ColumnId>;
}

/**
 * A table's columns from their one list, in order. The reader may hide any but
 * the pinned one, which says what the row is. Declare it at module scope.
 */
export function defineOrgManagerTableColumns<ColumnId extends string>({
  pinnedColumnIds,
  ...config
}: Omit<
  OrgManagerTableColumnsConfig<ColumnId>,
  "allColumnIds" | "menuOptions" | "toggleableColumnIds"
> & {
  pinnedColumnIds: ReadonlyArray<ColumnId>;
}): OrgManagerTableColumnsConfig<ColumnId> {
  const toggleable = config.dataColumns.filter(
    ({ id }) => !pinnedColumnIds.includes(id),
  );
  return {
    ...config,
    allColumnIds: config.dataColumns.map(({ id }) => id),
    menuOptions: toggleable.map(({ header, id }) => ({ id, label: header })),
    toggleableColumnIds: toggleable.map(({ id }) => id),
  };
}

/** Which visible columns a folded row puts on each of its two lines. */
export interface CompactColumnIds<ColumnId extends string> {
  readonly primary: ReadonlyArray<ColumnId>;
  readonly secondary: ReadonlyArray<ColumnId>;
}

function getCompactColumnIds<ColumnId extends string>(
  config: OrgManagerTableColumnsConfig<ColumnId>,
  visibleColumnIds: ReadonlyArray<ColumnId>,
): CompactColumnIds<ColumnId> {
  const isVisible = (id: ColumnId) => visibleColumnIds.includes(id);
  return {
    primary:
      config.compactPrimaryColumnIds?.filter(isVisible) ??
      visibleColumnIds.slice(0, 1),
    secondary:
      config.compactSecondaryColumnIds?.filter(isVisible) ??
      visibleColumnIds.slice(1),
  };
}

function compactSummaryColumn<ColumnId extends string>(
  { dataColumns }: OrgManagerTableColumnsConfig<ColumnId>,
  { primary, secondary }: CompactColumnIds<ColumnId>,
): MiniAppTableColumn {
  const toHeading = (id: ColumnId) => ({
    id,
    text: dataColumns.find((column) => column.id === id)?.header,
  });

  return {
    header: (
      <MiniAppCompactTableHeader
        primary={primary.map(toHeading)}
        secondary={secondary.map(toHeading)}
      />
    ),
    id: "summary",
  };
}

function buildOrgManagerTableColumns<ColumnId extends string>(input: {
  columnMenu: ReactNode;
  compact: boolean;
  compactColumnIds: CompactColumnIds<ColumnId>;
  config: OrgManagerTableColumnsConfig<ColumnId>;
  hiddenColumns: ReadonlySet<ColumnId>;
  showActions: boolean;
}): ReadonlyArray<MiniAppTableColumn> {
  const { columnMenu, compact, config, hiddenColumns, showActions } = input;
  const leadingColumns = compact
    ? [compactSummaryColumn(config, input.compactColumnIds)]
    : config.dataColumns.filter((column) => !hiddenColumns.has(column.id));
  if (showActions) {
    // When the kebab column trails the table it is the trailing edge, so
    // the column-menu trigger rides in its header to stay flush right — on the
    // last data column it would sit one narrow column in from the edge.
    return [
      ...leadingColumns,
      miniAppRowActionsColumn(ORG_MANAGER_LABELS.rowActionsColumn, columnMenu),
    ];
  }

  return addMiniAppTableHeaderAction(
    config.actionColumn
      ? [...leadingColumns, config.actionColumn]
      : leadingColumns,
    columnMenu,
  );
}

// Shared column assembly for the org-manager tables: persisted column
// visibility, a single summary column on compact (phone) layouts, and the
// kebab/actions column. The kebab is the one rule every table follows: it
// renders wherever a row context menu is wired, in windowed and routed layouts
// alike, and opens that same menu.
export function useOrgManagerTableColumns<ColumnId extends string>(
  config: OrgManagerTableColumnsConfig<ColumnId>,
  input: {
    compact: boolean;
    openRowContextMenu?: ((...args: never[]) => void) | undefined;
  },
): {
  columns: ReadonlyArray<MiniAppTableColumn>;
  compactColumnIds: CompactColumnIds<ColumnId>;
  showActions: boolean;
  visibleColumnIds: ReadonlyArray<ColumnId>;
} {
  const { compact } = input;
  const showActions = input.openRowContextMenu !== undefined;
  const columnVisibility = useMiniAppColumnVisibility<ColumnId>({
    storageKey: config.storageKey,
    toggleableColumnIds: config.toggleableColumnIds,
  });
  const visibleColumnIds = useMemo(
    () =>
      getVisibleMiniAppTableColumnIds(
        config.allColumnIds,
        columnVisibility.hiddenColumns,
      ),
    [config.allColumnIds, columnVisibility.hiddenColumns],
  );
  const compactColumnIds = useMemo(
    () => getCompactColumnIds(config, visibleColumnIds),
    [config, visibleColumnIds],
  );
  const columns = useMemo(
    () =>
      buildOrgManagerTableColumns({
        columnMenu: (
          <MiniAppColumnMenuButton
            ariaLabel={ORG_MANAGER_LABELS.columns}
            hiddenColumns={columnVisibility.hiddenColumns}
            options={config.menuOptions}
            stateLabels={{
              off: ORG_MANAGER_LABELS.columnsMenuStateOff,
              on: ORG_MANAGER_LABELS.columnsMenuStateOn,
            }}
            toggleColumn={columnVisibility.toggleColumn}
          />
        ),
        compact,
        compactColumnIds,
        config,
        hiddenColumns: columnVisibility.hiddenColumns,
        showActions,
      }),
    [
      compact,
      compactColumnIds,
      config,
      columnVisibility.hiddenColumns,
      columnVisibility.toggleColumn,
      showActions,
    ],
  );

  return { columns, compactColumnIds, showActions, visibleColumnIds };
}
