import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { SearchQueryInput } from "./SearchQueryInput";
import { SEARCH_RESULT_LABELS } from "./searchResultLabels";

afterEach(cleanup);

describe("SearchQueryInput", () => {
  test("invokes onSubmit on plain Enter and skips modified, already-prevented, or composing Enter", () => {
    let submitCount = 0;
    const view = render(
      <SearchQueryInput
        ariaLabel="Search documents"
        onChangeQuery={() => undefined}
        onSubmit={() => {
          submitCount += 1;
        }}
        placeholder="Search…"
        query=""
      />,
    );
    const input = view.getByRole("searchbox", { name: "Search documents" });

    expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
    expect(submitCount).toBe(1);

    for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey"]) {
      expect(fireEvent.keyDown(input, { [modifier]: true, key: "Enter" })).toBe(
        true,
      );
    }
    expect(submitCount).toBe(1);

    expect(fireEvent.keyDown(input, { isComposing: true, key: "Enter" })).toBe(
      true,
    );
    expect(submitCount).toBe(1);

    const preventedEvent = new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Enter",
    });
    preventedEvent.preventDefault();
    input.dispatchEvent(preventedEvent);
    expect(submitCount).toBe(1);
  });

  test("handles Escape and clear button with canClear and onClear, and falls back to onChangeQuery('')", () => {
    const queryChanges: string[] = [];
    let clearCount = 0;
    const inputRef = createRef<HTMLInputElement>();

    const view = render(
      <SearchQueryInput
        ariaLabel="Search documents"
        canClear
        inputRef={inputRef}
        onChangeQuery={(value) => queryChanges.push(value)}
        onClear={() => {
          clearCount += 1;
        }}
        placeholder="Search…"
        query=""
      />,
    );
    const input = view.getByRole("searchbox", { name: "Search documents" });

    // Empty query with canClear=true still renders the clear button and handles Escape via onClear.
    const clearButton = view.getByRole("button", {
      name: SEARCH_RESULT_LABELS.clearQueryAction,
    });
    expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
    expect(clearCount).toBe(1);
    expect(queryChanges).toEqual([]);

    fireEvent.click(clearButton);
    expect(clearCount).toBe(2);
    expect(document.activeElement).toBe(input);

    // Without onClear, Escape and the clear button fall back to onChangeQuery("").
    view.rerender(
      <SearchQueryInput
        ariaLabel="Search documents"
        canClear
        inputRef={inputRef}
        onChangeQuery={(value) => queryChanges.push(value)}
        placeholder="Search…"
        query=""
      />,
    );
    expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(false);
    fireEvent.click(
      view.getByRole("button", { name: SEARCH_RESULT_LABELS.clearQueryAction }),
    );
    expect(queryChanges).toEqual(["", ""]);

    // When query is empty and canClear is false, no clear button renders and Escape bubbles.
    view.rerender(
      <SearchQueryInput
        ariaLabel="Search documents"
        canClear={false}
        inputRef={inputRef}
        onChangeQuery={(value) => queryChanges.push(value)}
        placeholder="Search…"
        query=""
      />,
    );
    expect(
      view.queryByRole("button", {
        name: SEARCH_RESULT_LABELS.clearQueryAction,
      }),
    ).toBeNull();
    expect(fireEvent.keyDown(input, { key: "Escape" })).toBe(true);
    expect(queryChanges).toEqual(["", ""]);
  });
});
