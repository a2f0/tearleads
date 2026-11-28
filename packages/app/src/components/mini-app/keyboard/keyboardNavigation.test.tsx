import { afterEach, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useState } from "react";
import { useKeyboardGridNavigation } from "./useKeyboardGridNavigation";
import { useKeyboardListNavigation } from "./useKeyboardListNavigation";

afterEach(cleanup);

interface DemoItem {
  disabled?: boolean;
  id: string;
  label: string;
}

const DEMO_ITEMS: ReadonlyArray<DemoItem> = [
  { id: "a", label: "Alpha" },
  { disabled: true, id: "b", label: "Beta (disabled)" },
  { id: "c", label: "Gamma" },
  { id: "d", label: "Delta" },
];

function ListHarness({
  defaultActiveKey,
  items = DEMO_ITEMS,
  onActivate,
  onContextMenu,
  resetKey,
}: {
  defaultActiveKey?: string | null;
  items?: ReadonlyArray<DemoItem>;
  onActivate: (id: string) => void;
  onContextMenu?: (id: string) => void;
  resetKey?: string;
}) {
  const keyboard = useKeyboardListNavigation({
    canFocusItem: (item) => !item.disabled,
    defaultActiveKey,
    getItemKey: (item) => item.id,
    items,
    primary: true,
    resetKey,
  });

  return (
    <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
      {items.map((item, index) => (
        <button
          {...(item.disabled
            ? undefined
            : keyboard.getItemProps({
                index,
                key: item.id,
                onActivate: () => onActivate(item.id),
              }))}
          disabled={item.disabled}
          key={item.id}
          onContextMenu={(event) => {
            event.preventDefault();
            onContextMenu?.(item.id);
          }}
          type="button"
        >
          {item.label}
        </button>
      ))}
    </div>
  );
}

test("useKeyboardListNavigation supports roving tabindex, skipping disabled items, activation, and context menu shortcuts", () => {
  const activated: string[] = [];
  const contextOpened: string[] = [];
  const view = render(
    <ListHarness
      defaultActiveKey="c"
      onActivate={(id) => activated.push(id)}
      onContextMenu={(id) => contextOpened.push(id)}
    />,
  );

  const alpha = view.getByRole("button", { name: "Alpha" });
  const gamma = view.getByRole("button", { name: "Gamma" });
  const delta = view.getByRole("button", { name: "Delta" });

  // defaultActiveKey picks Gamma as initial Tab stop.
  expect(alpha.tabIndex).toBe(-1);
  expect(gamma.tabIndex).toBe(0);
  expect(delta.tabIndex).toBe(-1);

  // ArrowUp from Gamma skips disabled Beta and focuses Alpha.
  gamma.focus();
  fireEvent.keyDown(gamma, { key: "ArrowUp" });
  expect(document.activeElement).toBe(alpha);
  expect(alpha.tabIndex).toBe(0);
  expect(gamma.tabIndex).toBe(-1);

  // ArrowDown from Alpha skips disabled Beta and focuses Gamma.
  fireEvent.keyDown(alpha, { key: "ArrowDown" });
  expect(document.activeElement).toBe(gamma);

  // End jumps to Delta; Home jumps to Alpha.
  fireEvent.keyDown(gamma, { key: "End" });
  expect(document.activeElement).toBe(delta);
  fireEvent.keyDown(delta, { key: "Home" });
  expect(document.activeElement).toBe(alpha);

  // Plain Enter & Space activate once; Ctrl+Enter does not activate.
  fireEvent.keyDown(alpha, { key: "Enter" });
  fireEvent.keyDown(alpha, { key: " " });
  fireEvent.keyDown(alpha, { ctrlKey: true, key: "Enter" });
  expect(activated).toEqual(["a", "a"]);

  // Shift+F10, ContextMenu, and Alt+Enter trigger contextmenu on the item.
  fireEvent.keyDown(alpha, { key: "F10", shiftKey: true });
  fireEvent.keyDown(alpha, { key: "ContextMenu" });
  fireEvent.keyDown(alpha, { altKey: true, key: "Enter" });
  expect(contextOpened).toEqual(["a", "a", "a"]);
});

test("useKeyboardListNavigation resolves pending focus when a virtualized window shifts", async () => {
  const allItems = Array.from({ length: 40 }, (_, index) => ({
    id: `row-${index}`,
    label: `Row ${index}`,
  }));

  function VirtualHarness() {
    const [offset, setOffset] = useState(0);
    const [frame, setFrame] = useState<HTMLDivElement | null>(null);
    const windowRows = allItems.slice(offset, offset + 10);
    const keyboard = useKeyboardListNavigation({
      frame,
      getItemKey: (item) => item.id,
      items: windowRows,
      offset,
      rowHeight: 36,
      totalCount: allItems.length,
    });

    return (
      <div>
        <button onClick={() => setOffset(30)} type="button">
          Load tail
        </button>
        <div ref={setFrame} style={{ height: "180px", overflow: "auto" }}>
          <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
            {windowRows.map((item, localIndex) => (
              <button
                {...keyboard.getItemProps({
                  index: offset + localIndex,
                  key: item.id,
                })}
                key={item.id}
                type="button"
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const view = render(<VirtualHarness />);
  const row0 = view.getByRole("button", { name: "Row 0" });
  row0.focus();

  // Pressing End targets index 39 which is not yet mounted in the 0..9 window.
  fireEvent.keyDown(row0, { key: "End" });

  // Once the virtual window renders rows 30..39, pending focus lands on Row 39.
  fireEvent.click(view.getByRole("button", { name: "Load tail" }));
  const row39 = await view.findByRole("button", { name: "Row 39" });
  await waitFor(() => {
    expect(document.activeElement).toBe(row39);
  });
});

test("useKeyboardGridNavigation moves in 2D across columns, skips disabled tiles, and activates on Enter", () => {
  const items: ReadonlyArray<DemoItem> = [
    { id: "0", label: "Tile 0" },
    { id: "1", label: "Tile 1" },
    { id: "2", label: "Tile 2" },
    { id: "3", label: "Tile 3" },
    { disabled: true, id: "4", label: "Tile 4" },
    { id: "5", label: "Tile 5" },
  ];
  const onActivate = mock((_id: string) => {});

  function GridHarness() {
    const keyboard = useKeyboardGridNavigation({
      canFocusItem: (item) => !item.disabled,
      columns: 3,
      getItemKey: (item) => item.id,
      items,
      primary: true,
    });
    return (
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        {items.map((item, index) => (
          <button
            {...(item.disabled
              ? undefined
              : keyboard.getItemProps({
                  index,
                  key: item.id,
                  onActivate: () => onActivate(item.id),
                }))}
            disabled={item.disabled}
            key={item.id}
            type="button"
          >
            {item.label}
          </button>
        ))}
      </div>
    );
  }

  const view = render(<GridHarness />);
  const tile0 = view.getByRole("button", { name: "Tile 0" });
  const tile1 = view.getByRole("button", { name: "Tile 1" });
  const tile3 = view.getByRole("button", { name: "Tile 3" });
  const tile5 = view.getByRole("button", { name: "Tile 5" });

  expect(tile0.tabIndex).toBe(0);
  expect(tile1.tabIndex).toBe(-1);

  tile0.focus();
  // ArrowDown moves down one row (+3 columns) to Tile 3.
  fireEvent.keyDown(tile0, { key: "ArrowDown" });
  expect(document.activeElement).toBe(tile3);

  // ArrowRight from Tile 3 skips disabled Tile 4 to Tile 5.
  fireEvent.keyDown(tile3, { key: "ArrowRight" });
  expect(document.activeElement).toBe(tile5);

  // ArrowUp from Tile 5 moves to Tile 2; ArrowLeft to Tile 1; Enter activates Tile 1.
  fireEvent.keyDown(tile5, { key: "ArrowUp" });
  expect(document.activeElement).toBe(
    view.getByRole("button", { name: "Tile 2" }),
  );
  fireEvent.keyDown(document.activeElement as HTMLElement, {
    key: "ArrowLeft",
  });
  expect(document.activeElement).toBe(tile1);

  fireEvent.keyDown(tile1, { key: "Enter" });
  expect(onActivate.mock.calls).toEqual([["1"]]);
});
