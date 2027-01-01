import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import {
  createIdleCompositeFocusState,
  transitionKeyboardCompositeFocus,
} from "./keyboardCompositeMachine";
import { resolvePendingFocusFallback } from "./keyboardNavigation";
import {
  KeyboardItemButtons,
  makeDemoKeyboardItems,
  VirtualListTestHarness,
} from "./keyboardNavigation.testUtils";
import { useKeyboardListNavigation } from "./useKeyboardListNavigation";

afterEach(cleanup);

test("transitionKeyboardCompositeFocus enforces closed idle/pending transitions", () => {
  const initial = createIdleCompositeFocusState("r1", "default-a");
  expect(initial).toEqual({
    chosenKey: null,
    defaultActiveKey: "default-a",
    resetKey: "r1",
    status: "idle",
  });

  const pending = transitionKeyboardCompositeFocus(initial, {
    chosenKey: "row-10",
    pending: { direction: 1, index: 10, key: "row-10" },
    type: "request-pending",
  });
  expect(pending.status).toBe("pending");

  const cancelled = transitionKeyboardCompositeFocus(pending, {
    type: "cancel-pending",
  });
  expect(cancelled).toEqual({
    chosenKey: "row-10",
    defaultActiveKey: "default-a",
    resetKey: "r1",
    status: "idle",
  });

  const synced = transitionKeyboardCompositeFocus(cancelled, {
    defaultActiveKey: "default-b",
    resetKey: "r2",
    type: "sync-context",
  });
  expect(synced).toEqual({
    chosenKey: null,
    defaultActiveKey: "default-b",
    resetKey: "r2",
    status: "idle",
  });
});

test("non-virtualized lists focus without preventScroll and focusing table header chrome cancels pending focus", async () => {
  const focusCalls: Array<FocusOptions | undefined> = [];
  const plainItems = [
    { id: "a", label: "Alpha" },
    { id: "b", label: "Beta" },
  ];

  function PlainList() {
    const keyboard = useKeyboardListNavigation({
      getItemKey: (item) => item.id,
      items: plainItems,
    });
    return (
      <div {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        <KeyboardItemButtons
          getItemProps={keyboard.getItemProps}
          items={plainItems}
        />
      </div>
    );
  }

  const plainView = render(<PlainList />);
  const alpha = plainView.getByRole("button", { name: "Alpha" });
  const beta = plainView.getByRole("button", { name: "Beta" });
  const origFocus = beta.focus.bind(beta);
  beta.focus = (options?: FocusOptions) => {
    focusCalls.push(options);
    origFocus(options);
  };
  alpha.focus();
  fireEvent.keyDown(alpha, { key: "ArrowDown" });
  expect(document.activeElement).toBe(beta);
  expect(focusCalls).toEqual([undefined]);
  plainView.unmount();

  const allItems = makeDemoKeyboardItems(20, "item", "Item");
  const tableView = render(
    <VirtualListTestHarness
      allItems={allItems}
      frameHeight="120px"
      loadTailLabel="Load end"
      pageSize={5}
      renderBody={({
        containerProps,
        getItemProps,
        offset,
        setContainerNode,
        windowItems,
      }) => (
        <table {...containerProps} ref={setContainerNode}>
          <thead>
            <tr>
              <th>
                <button type="button">Sort Header</button>
              </th>
            </tr>
          </thead>
          <tbody>
            {windowItems.map((item, localIndex) => (
              <tr key={item.id}>
                <td>
                  <button
                    {...getItemProps({
                      index: offset + localIndex,
                      key: item.id,
                    })}
                    type="button"
                  >
                    {item.label}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      rowHeight={36}
      tailOffset={15}
    />,
  );
  const item0 = tableView.getByRole("button", { name: "Item 0" });
  const sortHeader = tableView.getByRole("button", { name: "Sort Header" });
  item0.focus();
  fireEvent.keyDown(item0, { key: "End" });

  // Focusing a non-item control inside the composite host must cancel pending
  // focus so the subsequent virtualized slice load does not steal focus back.
  sortHeader.focus();
  expect(document.activeElement).toBe(sortHeader);
  fireEvent.click(tableView.getByRole("button", { name: "Load end" }));
  await tableView.findByRole("button", { name: "Item 19" });
  expect(document.activeElement).toBe(sortHeader);
});

test("useKeyboardListNavigation still handles ArrowDown when target is a non-control child inside a row", () => {
  const rows = [
    { id: "r1", label: "Row One" },
    { id: "r2", label: "Row Two" },
  ];

  function SpanChildTable() {
    const keyboard = useKeyboardListNavigation({
      getItemKey: (row) => row.id,
      items: rows,
    });
    return (
      <table {...keyboard.containerProps} ref={keyboard.setContainerNode}>
        <tbody>
          {rows.map((row, index) => (
            <tr {...keyboard.getItemProps({ index, key: row.id })} key={row.id}>
              <td>
                <span>{row.label}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    );
  }

  const view = render(<SpanChildTable />);
  const rowElements =
    view.container.querySelectorAll<HTMLTableRowElement>("tbody tr");
  const firstRow = rowElements[0];
  const secondRow = rowElements[1];
  const firstSpan = view.getByText("Row One");
  if (!firstRow || !secondRow) {
    throw new Error("Expected two table rows.");
  }

  firstRow.focus();
  fireEvent.keyDown(firstSpan, { key: "ArrowDown" });
  expect(document.activeElement).toBe(secondRow);
});

test("resolvePendingFocusFallback clamps downward End jump when virtualized list shrinks", () => {
  const host = document.createElement("div");
  const btn0 = document.createElement("button");
  btn0.setAttribute("data-keyboard-item-index", "0");
  const btn1 = document.createElement("button");
  btn1.setAttribute("data-keyboard-item-index", "1");
  host.append(btn0, btn1);

  const items = [
    { disabled: false, id: "0" },
    { disabled: false, id: "1" },
    { disabled: true, id: "2" },
  ];
  const fallback = resolvePendingFocusFallback({
    canFocusItem: (item) => !item.disabled,
    host,
    items,
    offset: 0,
    pendingFocus: { direction: -1, index: 19, key: null },
    totalCount: items.length,
  });
  expect(fallback).toEqual({ direction: -1, index: 1, reversed: false });
});
