import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import {
  type MiniAppColumnSet,
  MiniAppColumnSetCells,
  useMiniAppColumnSet,
} from "./MiniAppColumnSet";
import { MiniAppTable, MiniAppTableRow } from "./MiniAppTable";

type TestColumnId = "name" | "kind" | "created" | "size";

const STORAGE_KEY = "mini-app-column-set:test";

const TEST_COLUMNS: MiniAppColumnSet<TestColumnId> = {
  columns: [
    { id: "name", label: "Name" },
    { id: "kind", label: "Kind", width: "6rem" },
    { id: "created", label: "Created", width: "10rem" },
    { id: "size", label: "Size", width: "5rem" },
  ],
  defaultHiddenColumnIds: ["created"],
  storageKey: STORAGE_KEY,
  toggleableColumnIds: ["kind", "created", "size"],
};

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

function TestTable() {
  const { columns, visibleColumnIds } = useMiniAppColumnSet(TEST_COLUMNS);
  return (
    <MiniAppTable aria-label="Things" columns={columns}>
      <MiniAppTableRow>
        <MiniAppColumnSetCells
          cells={{
            created: "Nov 30, 2026",
            kind: "Note",
            name: "Plan",
            size: "2 KB",
          }}
          columnIds={visibleColumnIds}
        />
      </MiniAppTableRow>
    </MiniAppTable>
  );
}

function headings(table: HTMLElement): string[] {
  return within(table)
    .getAllByRole("columnheader")
    .map(
      (heading) =>
        heading.querySelector(".mini-app-table-header-label")?.textContent ??
        heading.textContent ??
        "",
    );
}

function cellTexts(table: HTMLElement): string[] {
  return within(table)
    .getAllByRole("cell")
    .map((cell) => cell.textContent ?? "");
}

test("a default-hidden column stays out until the reader turns it on", () => {
  const view = render(<TestTable />);
  const table = view.getByRole("table", { name: "Things" });

  expect(headings(table)).toEqual(["Name", "Kind", "Size"]);
  expect(cellTexts(table)).toEqual(["Plan", "Note", "2 KB"]);

  fireEvent.click(view.getByRole("button", { name: "Columns" }));
  fireEvent.click(view.getByRole("checkbox", { name: "Created Off" }));

  expect(headings(table)).toEqual(["Name", "Kind", "Created", "Size"]);
  expect(cellTexts(table)).toEqual(["Plan", "Note", "Nov 30, 2026", "2 KB"]);
  expect(
    JSON.parse(globalThis.localStorage.getItem(STORAGE_KEY) ?? ""),
  ).toEqual([]);
});

test("the menu offers only toggleable columns, and the gear follows the trailing heading", () => {
  const view = render(<TestTable />);
  const table = view.getByRole("table", { name: "Things" });

  fireEvent.click(view.getByRole("button", { name: "Columns" }));
  expect(view.getAllByRole("checkbox")).toHaveLength(3);
  expect(view.queryByRole("checkbox", { name: /^Name/ })).toBeNull();

  fireEvent.click(view.getByRole("checkbox", { name: "Size On" }));

  expect(headings(table)).toEqual(["Name", "Kind"]);
  const trailing = within(table).getAllByRole("columnheader").at(-1);
  expect(
    trailing?.querySelector(".mini-app-column-menu-button"),
  ).not.toBeNull();
});

test("the column carrying the gear widens by it; the others keep their width", () => {
  const view = render(<TestTable />);
  const widths = Array.from(
    view.getByRole("table", { name: "Things" }).querySelectorAll("col"),
  ).map((col) => col.style.width);

  expect(widths[0]).toBe("");
  expect(widths[1]).toBe("6rem");
  expect(widths[2]).toContain("5rem");
  expect(widths[2]).toContain("--mini-app-column-menu-button-size");
});

test("a stored choice outranks the defaults", () => {
  globalThis.localStorage.setItem(STORAGE_KEY, JSON.stringify(["kind"]));
  const view = render(<TestTable />);

  expect(headings(view.getByRole("table", { name: "Things" }))).toEqual([
    "Name",
    "Created",
    "Size",
  ]);
});
