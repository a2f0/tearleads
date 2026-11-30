import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { useSearchEscapeClear } from "./useSearchEscapeClear";

afterEach(cleanup);

function SearchPanelHarness(props: {
  readonly initialQuery: string;
  readonly onSetQuery: (value: string) => void;
}) {
  const [query, setQuery] = useState(props.initialQuery);
  const { panelProps, queryInputRef } = useSearchEscapeClear(query, (value) => {
    props.onSetQuery(value);
    setQuery(value);
  });
  return (
    <div {...panelProps}>
      <input aria-label="Query" readOnly ref={queryInputRef} value={query} />
      <button type="button">Result</button>
      <button onKeyDown={(event) => event.preventDefault()} type="button">
        Open menu
      </button>
      <table data-keyboard-composite="true">
        <thead>
          <tr>
            <th>
              <button type="button">Table sort</button>
            </th>
          </tr>
        </thead>
      </table>
      <div data-keyboard-composite-header="true">
        <button type="button">Grid sort</button>
      </div>
    </div>
  );
}

function renderHarness(initialQuery: string) {
  const queryChanges: string[] = [];
  const view = render(
    <SearchPanelHarness
      initialQuery={initialQuery}
      onSetQuery={(value) => queryChanges.push(value)}
    />,
  );
  return { queryChanges, view };
}

describe("useSearchEscapeClear", () => {
  test("Escape from a result clears the query and focuses the search box", () => {
    const { queryChanges, view } = renderHarness("budget");
    const result = view.getByRole("button", { name: "Result" });
    result.focus();

    expect(fireEvent.keyDown(result, { key: "Escape" })).toBe(false);

    expect(queryChanges).toEqual([""]);
    const input = view.getByRole("textbox", { name: "Query" });
    expect(document.activeElement).toBe(input);
  });

  test("leaves Escape to table and grid header chrome", () => {
    const { queryChanges, view } = renderHarness("budget");

    for (const name of ["Table sort", "Grid sort"]) {
      const header = view.getByRole("button", { name });
      expect(fireEvent.keyDown(header, { key: "Escape" })).toBe(true);
    }

    expect(queryChanges).toEqual([]);
  });

  test("ignores an Escape a control already used, or one with a modifier", () => {
    const { queryChanges, view } = renderHarness("budget");
    const result = view.getByRole("button", { name: "Result" });

    fireEvent.keyDown(view.getByRole("button", { name: "Open menu" }), {
      key: "Escape",
    });
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
      expect(
        fireEvent.keyDown(result, { [modifier]: true, key: "Escape" }),
      ).toBe(true);
    }

    expect(queryChanges).toEqual([]);
  });

  test("lets Escape through when the query is already empty", () => {
    const { queryChanges, view } = renderHarness("");
    const result = view.getByRole("button", { name: "Result" });

    expect(fireEvent.keyDown(result, { key: "Escape" })).toBe(true);
    expect(queryChanges).toEqual([]);
  });
});
