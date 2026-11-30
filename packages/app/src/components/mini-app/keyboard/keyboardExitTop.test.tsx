import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { useKeyboardGridNavigation } from "./useKeyboardGridNavigation";
import { useKeyboardListNavigation } from "./useKeyboardListNavigation";

afterEach(cleanup);

interface DemoItem {
  disabled?: boolean;
  id: string;
  label: string;
}

function ListExitHarness(props: {
  items: ReadonlyArray<DemoItem>;
  allowExit?: boolean;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const keyboard = useKeyboardListNavigation({
    canFocusItem: (item) => !item.disabled,
    getItemKey: (item) => item.id,
    items: props.items,
    onExitTop: () => {
      if (props.allowExit === false) {
        return false;
      }
      searchRef.current?.focus();
      return document.activeElement === searchRef.current;
    },
  });

  return (
    <div>
      <input aria-label="Filter list" ref={searchRef} type="search" />
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        {props.items.map((item, index) => (
          <button
            {...(item.disabled
              ? undefined
              : keyboard.getItemProps({ index, key: item.id }))}
            disabled={item.disabled}
            key={item.id}
            type="button"
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

function GridExitHarness(props: {
  columns: number;
  items: ReadonlyArray<DemoItem>;
}) {
  const searchRef = useRef<HTMLInputElement>(null);
  const keyboard = useKeyboardGridNavigation({
    canFocusItem: (item) => !item.disabled,
    columns: props.columns,
    getItemKey: (item) => item.id,
    items: props.items,
    onExitTop: () => {
      searchRef.current?.focus();
      return document.activeElement === searchRef.current;
    },
  });

  return (
    <div>
      <input aria-label="Filter grid" ref={searchRef} type="search" />
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        {props.items.map((item, index) => (
          <button
            {...(item.disabled
              ? undefined
              : keyboard.getItemProps({ index, key: item.id }))}
            disabled={item.disabled}
            key={item.id}
            type="button"
          >
            {item.label}
          </button>
        ))}
      </div>
    </div>
  );
}

test("useKeyboardListNavigation exits from the topmost focusable row on plain non-repeating ArrowUp", () => {
  const items: ReadonlyArray<DemoItem> = [
    { disabled: true, id: "0", label: "Row 0" },
    { id: "1", label: "Row 1" },
    { id: "2", label: "Row 2" },
  ];
  const view = render(<ListExitHarness items={items} />);
  const searchInput = view.getByRole("searchbox", { name: "Filter list" });
  const row1 = view.getByRole("button", { name: "Row 1" });
  const row2 = view.getByRole("button", { name: "Row 2" });

  row2.focus();
  fireEvent.keyDown(row2, { key: "ArrowUp" });
  expect(document.activeElement).toBe(row1);

  // Held key-repeat, Home, PageUp, and modified ArrowUp stay on Row 1.
  expect(fireEvent.keyDown(row1, { key: "ArrowUp", repeat: true })).toBe(false);
  expect(document.activeElement).toBe(row1);
  fireEvent.keyDown(row1, { key: "Home" });
  fireEvent.keyDown(row1, { key: "PageUp" });
  fireEvent.keyDown(row1, { altKey: true, key: "ArrowUp" });
  expect(document.activeElement).toBe(row1);

  // A fresh ArrowUp tap skips disabled Row 0 and focuses the search box.
  expect(fireEvent.keyDown(row1, { key: "ArrowUp" })).toBe(false);
  expect(document.activeElement).toBe(searchInput);

  // When onExitTop returns false, focus stays on the top row without scrolling.
  view.rerender(<ListExitHarness allowExit={false} items={items} />);
  row1.focus();
  expect(fireEvent.keyDown(row1, { key: "ArrowUp" })).toBe(false);
  expect(document.activeElement).toBe(row1);
});

test("useKeyboardGridNavigation prefers the nearest focusable column on the row above and exits from the top focusable row", () => {
  // 3-column grid: Row 0 has Tile 0 disabled and Tiles 1..2 enabled; Row 1 has Tiles 3..5 enabled.
  const partialTopRow: ReadonlyArray<DemoItem> = [
    { disabled: true, id: "0", label: "Tile 0" },
    { id: "1", label: "Tile 1" },
    { id: "2", label: "Tile 2" },
    { id: "3", label: "Tile 3" },
    { id: "4", label: "Tile 4" },
    { id: "5", label: "Tile 5" },
  ];
  const view = render(<GridExitHarness columns={3} items={partialTopRow} />);
  const searchInput = view.getByRole("searchbox", { name: "Filter grid" });
  const tile1 = view.getByRole("button", { name: "Tile 1" });
  const tile3 = view.getByRole("button", { name: "Tile 3" });

  tile3.focus();
  // ArrowUp from Tile 3 (col 0) lands on nearest focusable Tile 1 (col 1), not Tile 2 (col 2).
  expect(fireEvent.keyDown(tile3, { key: "ArrowUp" })).toBe(false);
  expect(document.activeElement).toBe(tile1);

  // Held key-repeat on the top row stays on Tile 1 instead of overshooting or sliding sideways.
  expect(fireEvent.keyDown(tile1, { key: "ArrowUp", repeat: true })).toBe(
    false,
  );
  expect(document.activeElement).toBe(tile1);

  // A fresh ArrowUp from Tile 1 (top row, col 1) exits to the search box.
  expect(fireEvent.keyDown(tile1, { key: "ArrowUp" })).toBe(false);
  expect(document.activeElement).toBe(searchInput);

  // When the entire top row (Tiles 0..2) is disabled, Row 1 is the topmost focusable row.
  const disabledTopRow: ReadonlyArray<DemoItem> = [
    { disabled: true, id: "0", label: "Tile 0" },
    { disabled: true, id: "1", label: "Tile 1" },
    { disabled: true, id: "2", label: "Tile 2" },
    { id: "3", label: "Tile 3" },
    { id: "4", label: "Tile 4" },
    { id: "5", label: "Tile 5" },
  ];
  view.rerender(<GridExitHarness columns={3} items={disabledTopRow} />);
  const tile4 = view.getByRole("button", { name: "Tile 4" });
  tile4.focus();
  expect(fireEvent.keyDown(tile4, { key: "ArrowUp" })).toBe(false);
  expect(document.activeElement).toBe(searchInput);
});
