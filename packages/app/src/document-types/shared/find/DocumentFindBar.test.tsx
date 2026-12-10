import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { DocumentFindBar } from "./DocumentFindBar";

afterEach(cleanup);

function noop() {
  return undefined;
}

test("focuses input on focusRevision, steps on Enter/Shift+Enter, and closes on Escape", () => {
  const events: string[] = [];
  const view = render(
    <DocumentFindBar
      activeIndex={1}
      focusRevision={1}
      matchCase={false}
      matchCount={4}
      onClose={() => events.push("close")}
      onNext={() => events.push("next")}
      onPrevious={() => events.push("prev")}
      onQueryChange={(value) => events.push(`query:${value}`)}
      onToggleMatchCase={() => events.push("case")}
      query="note"
    />,
  );

  const input = view.getByLabelText("Find text") as HTMLInputElement;
  expect(document.activeElement).toBe(input);
  expect(view.getByText("2 of 4")).toBeTruthy();

  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(input, { key: "Escape" });
  fireEvent.click(view.getByRole("button", { name: "Match case" }));

  expect(events).toEqual(["next", "prev", "close", "case"]);
});

test("displays No matches and disables next/previous when query has zero hits", () => {
  const view = render(
    <DocumentFindBar
      activeIndex={-1}
      focusRevision={1}
      matchCase={true}
      matchCount={0}
      onClose={noop}
      onNext={noop}
      onPrevious={noop}
      onQueryChange={noop}
      onToggleMatchCase={noop}
      query="missing"
    />,
  );

  expect(view.getByText("No matches")).toBeTruthy();
  expect(
    (view.getByRole("button", { name: "Next match" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    (view.getByRole("button", { name: "Previous match" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    view
      .getByRole("button", { name: "Match case" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
});

test("appends plus sign when match count is truncated", () => {
  const view = render(
    <DocumentFindBar
      activeIndex={0}
      focusRevision={1}
      matchCase={false}
      matchCount={2000}
      onClose={noop}
      onNext={noop}
      onPrevious={noop}
      onQueryChange={noop}
      onToggleMatchCase={noop}
      query="a"
      truncated
    />,
  );

  expect(view.getByText("1 of 2000+")).toBeTruthy();
});
