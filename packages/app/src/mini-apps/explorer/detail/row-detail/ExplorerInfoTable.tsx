import { type ReactNode, useMemo } from "react";
import {
  MiniAppTable,
  type MiniAppTableColumn,
  MiniAppTableFrame,
  useMiniAppCompactTableFrame,
} from "../../../../components/mini-app/MiniAppTable";
import { getMiniAppVirtualFrameStyle } from "../../../../components/mini-app/virtual/MiniAppVirtual";
import { classNames } from "../../../../components/shared/classNames";
import type { ExplorerInfoRowDetailOpeners } from "./ExplorerInfoRowDetail";

/**
 * A Get Info table whose rows fold to two lines where it is narrow. Every row
 * opens its detail: its full fields, with ids that copy.
 */
export function ExplorerInfoTable<TRow>(params: {
  ariaLabel: string;
  /** Defined outside the component, so the columns keep their identity. */
  getColumns: (compact: boolean) => ReadonlyArray<MiniAppTableColumn>;
  getRowDetailOpeners: (row: TRow) => ExplorerInfoRowDetailOpeners;
  renderRow: (
    row: TRow,
    compact: boolean,
    openers: ExplorerInfoRowDetailOpeners,
  ) => ReactNode;
  rows: ReadonlyArray<TRow>;
}) {
  const { ariaLabel, getColumns, getRowDetailOpeners, renderRow, rows } =
    params;
  const { compact, frameRef, rowHeight } = useMiniAppCompactTableFrame();
  const columns = useMemo(() => getColumns(compact), [compact, getColumns]);

  return (
    <MiniAppTableFrame
      className={classNames(
        compact &&
          "mini-app-table-frame--compact mini-app-table-frame--two-line",
      )}
      ref={frameRef}
      style={getMiniAppVirtualFrameStyle(rowHeight)}
    >
      <MiniAppTable aria-label={ariaLabel} columns={columns}>
        {rows.map((row) => renderRow(row, compact, getRowDetailOpeners(row)))}
      </MiniAppTable>
    </MiniAppTableFrame>
  );
}
