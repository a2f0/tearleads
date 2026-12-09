import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { useSearchEscapeClear } from "./useSearchEscapeClear";

afterEach(cleanup);

function SearchPanelHarness(props: {
  readonly activeEmptySearch?: boolean;
  readonly initialQuery: string;
  readonly onClear: () => void;
}) {
  const [query, setQuery] = useState(props.initialQuery);
  const [activeEmpty, setActiveEmpty] = useState(
    props.activeEmptySearch === true,
  );
  const { panelProps, queryInputRef } = useSearchEscapeClear(
    query.length > 0 || activeEmpty,
    () => {
      props.onClear();
      setQuery("");
      setActiveEmpty(false);
    },
  );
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

function renderHarness(initialQuery: string, activeEmptySearch = false) {
  let clearCount = 0;
  const view = render(
    <SearchPanelHarness
      activeEmptySearch={activeEmptySearch}
      initialQuery={initialQuery}
      onClear={() => {
        clearCount += 1;
      }}
    />,
  );
  return { getClearCount: () => clearCount, view };
}

describe("useSearchEscapeClear", () => {
  test("Escape from a result clears the query and focuses the search box", () => {
    const { getClearCount, view } = renderHarness("budget");
    const result = view.getByRole("button", { name: "Result" });
    result.focus();

    expect(fireEvent.keyDown(result, { key: "Escape" })).toBe(false);

    expect(getClearCount()).toBe(1);
    const input = view.getByRole("textbox", { name: "Query" });
    expect(document.activeElement).toBe(input);
  });

  test("Escape clears an active empty-query browse-all search and focuses the search box", () => {
    const { getClearCount, view } = renderHarness("", true);
    const result = view.getByRole("button", { name: "Result" });
    result.focus();

    expect(fireEvent.keyDown(result, { key: "Escape" })).toBe(false);
    expect(getClearCount()).toBe(1);
    const input = view.getByRole("textbox", { name: "Query" });
    expect(document.activeElement).toBe(input);

    // Once cleared back to idle, Escape is allowed through.
    expect(fireEvent.keyDown(result, { key: "Escape" })).toBe(true);
    expect(getClearCount()).toBe(1);
  });

  test("leaves Escape to table and grid header chrome", () => {
    const { getClearCount, view } = renderHarness("budget");

    for (const name of ["Table sort", "Grid sort"]) {
      const header = view.getByRole("button", { name });
      expect(fireEvent.keyDown(header, { key: "Escape" })).toBe(true);
    }

    expect(getClearCount()).toBe(0);
  });

  test("ignores an Escape a control already used, or one with a modifier", () => {
    const { getClearCount, view } = renderHarness("budget");
    const result = view.getByRole("button", { name: "Result" });

    fireEvent.keyDown(view.getByRole("button", { name: "Open menu" }), {
      key: "Escape",
    });
    for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
      expect(
        fireEvent.keyDown(result, { [modifier]: true, key: "Escape" }),
      ).toBe(true);
    }

    expect(getClearCount()).toBe(0);
  });

  test("lets Escape through when nothing is active to clear", () => {
    const { getClearCount, view } = renderHarness("");
    const result = view.getByRole("button", { name: "Result" });

    expect(fireEvent.keyDown(result, { key: "Escape" })).toBe(true);
    expect(getClearCount()).toBe(0);
  });
});
