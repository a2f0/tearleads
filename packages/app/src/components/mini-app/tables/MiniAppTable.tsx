import { useLongPress } from "@tearleads/windowing";
import {
  type ButtonHTMLAttributes,
  forwardRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type TableHTMLAttributes,
  type TdHTMLAttributes,
  type ThHTMLAttributes,
  useId,
} from "react";
import { classNames } from "../../shared/classNames";
import { useMiniAppColumnResize } from "./MiniAppColumnResize";
import type { MiniAppColumnWidthsControl } from "./MiniAppColumnWidths";
import { MiniAppRowActionsButton } from "./MiniAppRowActionsButton";
import "./MiniAppTable.css";
import "./MiniAppTableEdges.css";
import "./MiniAppRowDividers.css";

export interface MiniAppTableColumn {
  ariaSort?: ThHTMLAttributes<HTMLTableCellElement>["aria-sort"] | undefined;
  className?: string | undefined;
  header: ReactNode;
  id: string;
  /**
   * The least a column with no `width` shrinks to in a table with
   * `columnWidths`, before the table scrolls sideways instead.
   */
  minWidth?: string | undefined;
  /**
   * Names the column in the resize handles on its edges ("Resize Name and Type
   * columns"), and is what makes it resizable in a table with `columnWidths`:
   * an edge gets a handle when the columns on both sides of it carry one.
   */
  resizeLabel?: string | undefined;
  /**
   * Omit on the one column that takes the table's spare width. A table with
   * `columnWidths` needs such a column to resize at all.
   */
  width?: string | undefined;
}

type MiniAppTableProps = TableHTMLAttributes<HTMLTableElement> & {
  columns: ReadonlyArray<MiniAppTableColumn>;
  /**
   * The widths the reader chose (`useMiniAppColumnWidths`), which also lets
   * them drag the edges between columns that carry a `resizeLabel`. The table
   * then sets its own `min-width`. Leave it out while the table is folded.
   */
  columnWidths?: MiniAppColumnWidthsControl | undefined;
};

export type MiniAppTableEmptyRowProps = HTMLAttributes<HTMLTableRowElement> & {
  children: ReactNode;
  colSpan: number;
};

type MiniAppTableHeaderContentProps = HTMLAttributes<HTMLSpanElement> & {
  action: ReactNode;
  children: ReactNode;
};

type MiniAppTableTextProps = HTMLAttributes<HTMLSpanElement> & {
  muted?: boolean | undefined;
  truncate?: boolean | undefined;
};

type MiniAppTableRowProps = HTMLAttributes<HTMLTableRowElement> & {
  interactive?: boolean | undefined;
  onActivate?: ((event: MouseEvent<HTMLTableRowElement>) => void) | undefined;
  selected?: boolean | undefined;
};

/**
 * Fits the longest `formatMiniAppDateTime` string ("Sep 30, 2026, 12:59 PM",
 * 22 characters) on one line in a fixed-layout table where another column
 * absorbs slack. Cells use the app's monospace face at `--font-size-sm`, which
 * a touch layout enlarges, so the width tracks it: 0.6em a character, plus the
 * cell's horizontal padding.
 */
export const MINI_APP_TABLE_DATE_COLUMN_WIDTH =
  "calc(13.5 * var(--font-size-sm) + 2 * var(--space-sm))";

/**
 * Descendants that own their activation: a click on one of these belongs to it,
 * not to the row.
 */
const MINI_APP_ROW_CONTROL_SELECTOR =
  "a, button, input, label, select, textarea";

function isMiniAppRowControlTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(MINI_APP_ROW_CONTROL_SELECTOR) !== null
  );
}

export const MiniAppTableFrame = forwardRef<
  HTMLDivElement,
  HTMLAttributes<HTMLDivElement>
>(function MiniAppTableFrame({ className, ...props }, ref) {
  return (
    <div
      {...props}
      className={classNames("mini-app-table-frame", className)}
      ref={ref}
    />
  );
});

export const MiniAppTable = forwardRef<HTMLTableElement, MiniAppTableProps>(
  function MiniAppTable(
    { children, className, columns, columnWidths, style, ...props },
    ref,
  ) {
    const { layout, renderHandle } = useMiniAppColumnResize(
      columns,
      columnWidths,
    );
    const headingId = useId();

    return (
      <table
        {...props}
        className={classNames(
          "mini-app-table",
          layout.minWidth !== undefined && "mini-app-table--resizable",
          className,
        )}
        ref={ref}
        style={
          layout.minWidth === undefined
            ? style
            : { ...style, minWidth: layout.minWidth }
        }
      >
        <colgroup>
          {columns.map((column, index) => {
            const width = layout.colWidths[index];
            return (
              <col
                className={column.className}
                key={column.id}
                style={width ? { width } : undefined}
              />
            );
          })}
        </colgroup>
        <thead>
          <tr>
            {columns.map((column, index) => {
              const handle = renderHandle(index);
              // A heading is named from its content and a handle is a labelled
              // control, so a heading holding one names itself by its own
              // content alone: "Type", not "Resize Name and Type columns Type".
              const labelId = handle ? `${headingId}-${index}` : undefined;
              return (
                <th
                  aria-labelledby={labelId}
                  aria-sort={column.ariaSort}
                  className={column.className}
                  key={column.id}
                  scope="col"
                >
                  {handle}
                  {labelId ? (
                    <span
                      className="mini-app-column-heading-label"
                      id={labelId}
                    >
                      {column.header}
                    </span>
                  ) : (
                    column.header
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    );
  },
);

function MiniAppTableHeaderContent({
  action,
  children,
  className,
  ...props
}: MiniAppTableHeaderContentProps) {
  return (
    <span
      {...props}
      className={classNames("mini-app-table-header-content", className)}
    >
      <span className="mini-app-table-header-label">{children}</span>
      {action}
    </span>
  );
}

export function addMiniAppTableHeaderAction(
  columns: ReadonlyArray<MiniAppTableColumn>,
  action: ReactNode,
): ReadonlyArray<MiniAppTableColumn> {
  if (!action || columns.length === 0) {
    return columns;
  }

  const actionColumnIndex = columns.length - 1;
  return columns.map((column, index) =>
    index === actionColumnIndex
      ? {
          ...column,
          header: (
            <MiniAppTableHeaderContent action={action}>
              {column.header}
            </MiniAppTableHeaderContent>
          ),
        }
      : column,
  );
}

export const MiniAppInfoTable = forwardRef<
  HTMLTableElement,
  TableHTMLAttributes<HTMLTableElement>
>(function MiniAppInfoTable({ children, className, ...props }, ref) {
  return (
    <table
      {...props}
      className={classNames("mini-app-info-table", className)}
      ref={ref}
    >
      {children}
    </table>
  );
});

export function MiniAppInfoRow({
  children,
  label,
  title,
}: {
  children: ReactNode;
  label: ReactNode;
  title?: string | null | undefined;
}) {
  return (
    <tr>
      <th scope="row">{label}</th>
      <td title={title ?? undefined}>{children}</td>
    </tr>
  );
}

/**
 * `onActivate` makes the *whole* row a click target for its primary action —
 * the row's own controls (the name button, the kebab, links) keep their clicks,
 * and everything else in the row falls through to `onActivate`. Pair it with a
 * real cell button that carries the same action so keyboard and screen-reader
 * users still have a focusable, labelled control.
 *
 * This deliberately does the row-wide hit area in JS rather than with an
 * absolutely positioned overlay anchored to the `<tr>`: WebKit does not make a
 * relatively positioned table row a containing block, so such an overlay
 * resolves against the scroll frame instead of the row. Every row's overlay
 * then covers the entire list and the last one wins hit-testing, so on iOS
 * (including the Capacitor WKWebView) every tap activated the bottom row.
 */
export const MiniAppTableRow = forwardRef<
  HTMLTableRowElement,
  MiniAppTableRowProps
>(function MiniAppTableRow(
  {
    className,
    interactive = false,
    onActivate,
    onClick,
    onContextMenu,
    selected = false,
    ...props
  },
  ref,
) {
  // Touch devices have no right-click; long-press an interactive row to reach
  // the same `onContextMenu` actions a mouse user gets (the press dispatches a
  // native `contextmenu` event). Non-interactive rows keep their handler for
  // desktop right-click but skip the touch synthesis.
  const longPress = useLongPress(interactive && Boolean(onContextMenu));
  const handleClick = onActivate
    ? (event: MouseEvent<HTMLTableRowElement>) => {
        onClick?.(event);
        if (!isMiniAppRowControlTarget(event.target)) {
          onActivate(event);
        }
      }
    : onClick;

  return (
    <tr
      {...props}
      {...longPress}
      onClick={handleClick}
      onContextMenu={onContextMenu}
      className={classNames(
        "mini-app-table-row",
        interactive && "mini-app-table-row--interactive",
        selected && "mini-app-table-row--selected",
        className,
      )}
      ref={ref}
    />
  );
});

export const MiniAppTableCell = forwardRef<
  HTMLTableCellElement,
  TdHTMLAttributes<HTMLTableCellElement>
>(function MiniAppTableCell({ className, ...props }, ref) {
  return (
    <td
      {...props}
      className={classNames("mini-app-table-cell", className)}
      ref={ref}
    />
  );
});

export const MiniAppTableEmptyRow = forwardRef<
  HTMLTableRowElement,
  MiniAppTableEmptyRowProps
>(function MiniAppTableEmptyRow({ children, colSpan, ...props }, ref) {
  return (
    <MiniAppTableRow {...props} ref={ref}>
      <MiniAppTableCell className="mini-app-table-empty" colSpan={colSpan}>
        {children}
      </MiniAppTableCell>
    </MiniAppTableRow>
  );
});

export const MiniAppTableText = forwardRef<
  HTMLSpanElement,
  MiniAppTableTextProps
>(function MiniAppTableText(
  { className, muted = false, truncate = true, ...props },
  ref,
) {
  return (
    <span
      {...props}
      className={classNames(
        "mini-app-table-text",
        truncate && "mini-app-table-text--truncate",
        muted && "mini-app-table-text--muted",
        className,
      )}
      ref={ref}
    />
  );
});

export const MiniAppTableActionButton = forwardRef<
  HTMLButtonElement,
  ButtonHTMLAttributes<HTMLButtonElement>
>(function MiniAppTableActionButton(
  { className, type = "button", ...props },
  ref,
) {
  return (
    <button
      {...props}
      className={classNames("mini-app-table-action", className)}
      ref={ref}
      type={type}
    />
  );
});

/**
 * The shared trailing "actions" (kebab) column definition — a narrow,
 * right-aligned column whose header carries a visually-hidden label. Pair with
 * {@link MiniAppRowActionsCell} in each body row. When this column is present
 * it is the table's trailing edge, so a column-menu trigger belongs in its
 * header (pass it as `action`) rather than via
 * {@link addMiniAppTableHeaderAction}, which would seat the trigger one column
 * in from the edge on the last data column.
 */
export function miniAppRowActionsColumn(
  headingLabel: string,
  action?: ReactNode,
): MiniAppTableColumn {
  return {
    className: "mini-app-row-actions-column",
    header: (
      <>
        <span className="mini-app-row-actions-heading">{headingLabel}</span>
        {action}
      </>
    ),
    id: "actions",
    width: "var(--mini-app-row-actions-column-width, 2.25rem)",
  };
}

/**
 * The body cell for the {@link miniAppRowActionsColumn} column: a kebab button
 * that opens the row's actions. `onOpen` receives the click/contextmenu event
 * (already `stopPropagation`-ed so it never triggers the row's own click) and
 * should open the same context menu a right-click / long-press would.
 */
export function MiniAppRowActionsCell({
  label,
  onOpen,
  tabIndex = -1,
}: {
  label: string;
  onOpen: (event: MouseEvent<HTMLElement>) => void;
  tabIndex?: number | undefined;
}) {
  const openFromEvent = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onOpen(event);
  };

  // Keyboard-activate the button without the Enter/Space keydown bubbling to the
  // row's own onKeyDown handler, which would `preventDefault()` the button's
  // native click and navigate the row instead of opening the menu.
  const stopRowActivationKeys = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.stopPropagation();
    }
  };

  return (
    <MiniAppTableCell className="mini-app-row-actions-cell" key="actions">
      <MiniAppRowActionsButton
        aria-label={label}
        onClick={openFromEvent}
        onContextMenu={openFromEvent}
        onKeyDown={stopRowActivationKeys}
        tabIndex={tabIndex}
        title={label}
      />
    </MiniAppTableCell>
  );
}
