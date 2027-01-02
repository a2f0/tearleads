import { expect } from "bun:test";
import type { RenderResult } from "@testing-library/react";

/**
 * The kebab column is the table's trailing edge on a tablet, so the columns
 * menu's trigger rides in its header instead of sitting one narrow column in
 * from the edge.
 */
export function expectColumnsMenuAtTableEdge(
  view: RenderResult,
  columnsMenuLabel: string,
) {
  const lastHeaderCell = [...view.container.querySelectorAll("thead th")].at(
    -1,
  );
  const columnsButton = view.getByRole("button", { name: columnsMenuLabel });

  expect(
    lastHeaderCell?.classList.contains("mini-app-row-actions-column"),
  ).toBe(true);
  expect(lastHeaderCell?.contains(columnsButton)).toBe(true);
}

/** An empty table says so in one cell across all of its columns. */
export function expectEmptyRow(
  view: RenderResult,
  text: string,
  columnCount: number,
) {
  expect(view.getByText(text)).toBeTruthy();
  expect(
    view.container
      .querySelector(".mini-app-table-empty")
      ?.getAttribute("colspan"),
  ).toBe(String(columnCount));
}

/**
 * Every body row's cell under the named column. The column is found by its
 * accessible name rather than by position, so switching another column on or off
 * does not silently move which cell an assertion reads.
 */
export function cellsUnder(view: RenderResult, name: string) {
  const index = view
    .getAllByRole("columnheader")
    .indexOf(view.getByRole("columnheader", { name }));
  return view
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.querySelectorAll("td")[index]?.textContent);
}
