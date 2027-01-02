import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import {
  MiniAppInfoTable,
  MiniAppTable,
  MiniAppTableActionButton,
  MiniAppTableCell,
  MiniAppTableEmptyRow,
  MiniAppTableFrame,
  MiniAppTableRow,
  MiniAppTableText,
} from "./MiniAppTable";

afterEach(cleanup);

test("every part of a table passes on its ref, class and attributes", () => {
  const refs = {
    action: createRef<HTMLButtonElement>(),
    cell: createRef<HTMLTableCellElement>(),
    empty: createRef<HTMLTableRowElement>(),
    frame: createRef<HTMLDivElement>(),
    info: createRef<HTMLTableElement>(),
    row: createRef<HTMLTableRowElement>(),
    table: createRef<HTMLTableElement>(),
    text: createRef<HTMLSpanElement>(),
  };
  const shared = (title: string) => ({ className: "own", title });
  render(
    <MiniAppTableFrame ref={refs.frame} {...shared("frame")}>
      <MiniAppTable ref={refs.table} columns={[]} {...shared("table")}>
        <MiniAppTableRow ref={refs.row} {...shared("row")}>
          <MiniAppTableCell ref={refs.cell} {...shared("cell")}>
            <MiniAppTableText ref={refs.text} {...shared("text")} />
            <MiniAppTableActionButton ref={refs.action} {...shared("action")} />
          </MiniAppTableCell>
        </MiniAppTableRow>
        <MiniAppTableEmptyRow ref={refs.empty} colSpan={2} {...shared("empty")}>
          Nothing
        </MiniAppTableEmptyRow>
      </MiniAppTable>
      <MiniAppInfoTable ref={refs.info} {...shared("info")} />
    </MiniAppTableFrame>,
  );

  expect(
    Object.entries(refs).map(([name, { current }]) => [
      name,
      current?.title,
      current?.className,
    ]),
  ).toEqual([
    ["action", "action", "mini-app-table-action own"],
    ["cell", "cell", "mini-app-table-cell own"],
    ["empty", "empty", "mini-app-table-row own"],
    ["frame", "frame", "mini-app-table-frame own"],
    ["info", "info", "mini-app-info-table own"],
    ["row", "row", "mini-app-table-row own"],
    ["table", "table", "mini-app-table own"],
    ["text", "text", "mini-app-table-text mini-app-table-text--truncate own"],
  ]);
  expect(refs.action.current?.type).toBe("button");
});
