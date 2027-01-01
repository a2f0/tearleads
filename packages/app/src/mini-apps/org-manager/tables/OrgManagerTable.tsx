import { Fragment, type MouseEventHandler, type ReactNode } from "react";
import {
  type KeyboardRovingItemProps,
  useKeyboardListNavigation,
} from "../../../components/mini-app/keyboard/useKeyboardListNavigation";
import {
  MiniAppCompactTableCell,
  type MiniAppCompactTableField,
  MiniAppTable,
  MiniAppTableCell,
  MiniAppTableFrame,
  MiniAppTableText,
  type useMiniAppColumnWidths,
  useMiniAppCompactTableRows,
} from "../../../components/mini-app/MiniAppTable";
import {
  getMiniAppVirtualFrameStyle,
  MiniAppVirtualTableRows,
} from "../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../components/shared/classNames";
import {
  type OrgManagerTableColumnsConfig,
  useOrgManagerTableColumns,
} from "./orgManagerTableColumns";

/**
 * What a row shows in one column, in both layouts. `content` is for a value
 * that is more than text, and goes without the label a folded row reads out;
 * null is a column the row has nothing for.
 */
export type OrgManagerCell =
  | { readonly text: string; readonly title?: string | undefined }
  | { readonly content: ReactNode }
  | null;

interface OrgManagerTableInput<Row, ColumnId extends string> {
  readonly config: OrgManagerTableColumnsConfig<ColumnId>;
  readonly defaultActiveKey?: string | null | undefined;
  readonly getRowKey: (row: Row) => string;
  /** Whether the keyboard reaches the rows; rows that open nothing stay out. */
  readonly interactive?: boolean | undefined;
  readonly openRowContextMenu?: ((...args: never[]) => void) | undefined;
  readonly rows: ReadonlyArray<Row>;
}

/**
 * The parts of an org-manager list table: virtual rows that fold onto two lines
 * on a phone or in a narrow frame, roving keyboard focus, and the column menu.
 * Draw it with {@link OrgManagerTable} and its rows' cells with
 * {@link OrgManagerRowCells}.
 */
export function useOrgManagerTable<Row, ColumnId extends string>({
  config,
  defaultActiveKey,
  getRowKey,
  interactive = true,
  openRowContextMenu,
  rows,
}: OrgManagerTableInput<Row, ColumnId>) {
  const virtual = useMiniAppCompactTableRows({ rows });
  const { compact, rowHeight } = virtual;
  const keyboard = useKeyboardListNavigation({
    defaultActiveKey,
    frame: virtual.frame,
    getItemKey: getRowKey,
    items: virtual.rows,
    offset: virtual.offset,
    primary: interactive,
    rowHeight,
    totalCount: virtual.totalCount,
  });
  const tableColumns = useOrgManagerTableColumns(config, {
    compact,
    openRowContextMenu,
  });

  return {
    ...tableColumns,
    compact,
    config,
    getRowKey,
    interactive,
    keyboard,
    virtual,
  };
}

type OrgManagerTableModel<Row, ColumnId extends string> = ReturnType<
  typeof useOrgManagerTable<Row, ColumnId>
>;

/** What a row reads of its table to lay out its cells. */
export type OrgManagerTableLayout<ColumnId extends string> = Pick<
  OrgManagerTableModel<never, ColumnId>,
  "compact" | "compactColumnIds" | "config" | "showActions" | "visibleColumnIds"
>;

export function OrgManagerTable<Row, ColumnId extends string>({
  children,
  columnWidths,
  inset = false,
  label,
  onContextMenu,
  renderRow,
  table,
}: {
  /** Drawn in the frame after the rows, such as the open row's menu. */
  children?: ReactNode;
  columnWidths?: ReturnType<typeof useMiniAppColumnWidths> | undefined;
  /** Keeps the frame inside its panel's padding instead of meeting its edges. */
  inset?: boolean | undefined;
  label: string;
  onContextMenu?: MouseEventHandler<HTMLDivElement> | undefined;
  renderRow: (
    row: Row,
    getKeyboardProps: (
      onActivate: (() => void) | undefined,
    ) => KeyboardRovingItemProps | undefined,
  ) => ReactNode;
  table: OrgManagerTableModel<Row, ColumnId>;
}) {
  const { columns, compact, getRowKey, interactive, keyboard, virtual } = table;

  return (
    <MiniAppTableFrame
      className={classNames(
        "mini-app-table-frame--virtual mini-app-table-frame--compact",
        !inset && "mini-app-table-frame--bleed mini-app-table-frame--edges",
        "org-manager-virtual-table",
        compact && "mini-app-table-frame--two-line",
      )}
      onContextMenu={onContextMenu}
      ref={virtual.frameRef}
      style={getMiniAppVirtualFrameStyle(virtual.rowHeight)}
    >
      <MiniAppTable
        {...(interactive ? keyboard.containerProps : undefined)}
        aria-label={label}
        columnWidths={compact ? undefined : columnWidths}
        columns={columns}
        ref={interactive ? keyboard.setContainerNode : undefined}
      >
        <MiniAppVirtualTableRows
          bottomPadding={virtual.bottomPadding}
          colSpan={columns.length}
          topPadding={virtual.topPadding}
        >
          {virtual.rows.map((row, localIndex) => {
            const key = getRowKey(row);
            return (
              <Fragment key={key}>
                {renderRow(row, (onActivate) =>
                  interactive
                    ? keyboard.getItemProps({
                        index: virtual.offset + localIndex,
                        key,
                        onActivate,
                      })
                    : undefined,
                )}
              </Fragment>
            );
          })}
        </MiniAppVirtualTableRows>
      </MiniAppTable>
      {children}
    </MiniAppTableFrame>
  );
}

/** A row's values: a cell for each visible column, or two lines when folded. */
export function OrgManagerRowCells<ColumnId extends string>({
  getCell,
  table,
}: {
  getCell: (columnId: ColumnId) => OrgManagerCell;
  table: OrgManagerTableLayout<ColumnId>;
}) {
  if (!table.compact) {
    return table.visibleColumnIds.map((id) => {
      const cell = getCell(id);
      return (
        <MiniAppTableCell key={id}>
          {cell && "content" in cell
            ? cell.content
            : cell && (
                <MiniAppTableText title={cell.title}>
                  {cell.text}
                </MiniAppTableText>
              )}
        </MiniAppTableCell>
      );
    });
  }

  const toField = (id: ColumnId): MiniAppCompactTableField => {
    const cell = getCell(id);
    return cell && "content" in cell
      ? { content: cell.content, id }
      : {
          id,
          label: table.config.dataColumns.find((column) => column.id === id)
            ?.header,
          text: cell?.text ?? "",
          title: cell?.title,
        };
  };
  return (
    <MiniAppCompactTableCell
      primary={table.compactColumnIds.primary.map(toField)}
      secondary={table.compactColumnIds.secondary.map(toField)}
    />
  );
}
