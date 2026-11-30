import { type ReactNode, useMemo } from "react";
import {
  MiniAppColumnMenuButton,
  type MiniAppColumnMenuOption,
} from "./MiniAppColumnMenuButton";
import { useMiniAppColumnVisibility } from "./MiniAppColumnVisibility";
import {
  addMiniAppTableHeaderAction,
  MiniAppTableCell,
  type MiniAppTableColumn,
} from "./MiniAppTable";

/** One column of a table whose reader chooses which columns it shows. */
export interface MiniAppColumnSetColumn<ColumnId extends string>
  extends Omit<MiniAppTableColumn, "header" | "id"> {
  /** The heading, when it is more than the column's `label`. */
  header?: ReactNode;
  id: ColumnId;
  /** Names the column in the column menu, and heads it unless `header` does. */
  label: string;
}

/**
 * Everything a table's column menu needs, declared once beside the table: its
 * columns in order, which of them the reader may hide, which start hidden, and
 * where the reader's choice is kept. Declare it at module scope (or memoize it);
 * the hook keys its memoized columns on the object.
 */
export interface MiniAppColumnSet<ColumnId extends string> {
  columns: ReadonlyArray<MiniAppColumnSetColumn<ColumnId>>;
  /** Hidden until the reader opts in. A stored choice, even "none", wins. */
  defaultHiddenColumnIds?: ReadonlyArray<ColumnId> | undefined;
  /** The localStorage key that keeps the reader's hidden set. */
  storageKey: string;
  /** The columns the menu offers; the rest always show. */
  toggleableColumnIds: ReadonlyArray<ColumnId>;
}

const COLUMN_MENU_LABELS = { button: "Columns", off: "Off", on: "On" };

/**
 * The trigger rides in the trailing heading beside its label, and a frame that
 * runs to the surface's edges pads that heading by its edge inset
 * (MiniAppTableEdges.css), so a column with a set width grows by both rather
 * than cutting its label short. The kebab column Explorer's trigger rides in
 * budgets for the inset the same way.
 */
const COLUMN_MENU_ALLOWANCE =
  "var(--mini-app-column-menu-button-size) + var(--space-xs) + var(--mini-app-table-edge-inset, 0px)";

function toTableColumn<ColumnId extends string>(
  { header, label, ...column }: MiniAppColumnSetColumn<ColumnId>,
  carriesMenu: boolean,
): MiniAppTableColumn {
  return {
    ...column,
    header: header ?? label,
    width:
      carriesMenu && column.width !== undefined
        ? `calc(${column.width} + ${COLUMN_MENU_ALLOWANCE})`
        : column.width,
  };
}

function getColumnMenuOptions<ColumnId extends string>(
  set: MiniAppColumnSet<ColumnId>,
): ReadonlyArray<MiniAppColumnMenuOption<ColumnId>> {
  return set.columns.flatMap(({ id, label }) =>
    set.toggleableColumnIds.includes(id) ? [{ id, label }] : [],
  );
}

/**
 * A table's visible columns, with the gear that shows and hides them in the
 * trailing heading, as Explorer's item list and the other mini-app lists draw
 * it. Pair the result with {@link MiniAppColumnSetCells} in each row.
 */
export function useMiniAppColumnSet<ColumnId extends string>(
  set: MiniAppColumnSet<ColumnId>,
): {
  columns: ReadonlyArray<MiniAppTableColumn>;
  visibleColumnIds: ReadonlyArray<ColumnId>;
} {
  const { hiddenColumns, toggleColumn } = useMiniAppColumnVisibility({
    defaultHiddenColumnIds: set.defaultHiddenColumnIds,
    storageKey: set.storageKey,
    toggleableColumnIds: set.toggleableColumnIds,
  });
  const menuOptions = useMemo(() => getColumnMenuOptions(set), [set]);
  const visibleColumns = useMemo(
    () => set.columns.filter((column) => !hiddenColumns.has(column.id)),
    [hiddenColumns, set],
  );
  const columns = useMemo(() => {
    const lastIndex = visibleColumns.length - 1;
    return addMiniAppTableHeaderAction(
      visibleColumns.map((column, index) =>
        toTableColumn(column, index === lastIndex),
      ),
      <MiniAppColumnMenuButton
        ariaLabel={COLUMN_MENU_LABELS.button}
        hiddenColumns={hiddenColumns}
        options={menuOptions}
        stateLabels={{
          off: COLUMN_MENU_LABELS.off,
          on: COLUMN_MENU_LABELS.on,
        }}
        toggleColumn={toggleColumn}
      />,
    );
  }, [hiddenColumns, menuOptions, toggleColumn, visibleColumns]);
  const visibleColumnIds = useMemo(
    () => visibleColumns.map((column) => column.id),
    [visibleColumns],
  );

  return { columns, visibleColumnIds };
}

/** A row's cells for the columns showing, in their order. */
export function MiniAppColumnSetCells<ColumnId extends string>({
  cells,
  columnIds,
}: {
  cells: Readonly<Record<ColumnId, ReactNode>>;
  columnIds: ReadonlyArray<ColumnId>;
}) {
  return (
    <>
      {columnIds.map((id) => (
        <MiniAppTableCell key={id}>{cells[id]}</MiniAppTableCell>
      ))}
    </>
  );
}
