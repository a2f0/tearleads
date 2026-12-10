import { afterEach, expect, test } from "bun:test";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { DefaultLoroDocumentFields } from "./DefaultLoroDocumentApp";

afterEach(cleanup);

test("searches and highlights serialized raw document JSON and restores focus on Escape", async () => {
  const view = render(
    <WindowMenuProvider>
      <WindowToolBar />
      <DefaultLoroDocumentFields
        documentKind="custom_kind"
        structuredFields={{
          alpha: "token value",
          beta: "TOKEN again",
        }}
        text="third token"
      />
    </WindowMenuProvider>,
  );

  const findButton = await waitFor(() =>
    view.getByRole("button", { name: "Find" }),
  );
  fireEvent.click(findButton);

  const input = view.getByLabelText("Find text") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "token" } });
  expect(view.getByText("1 of 3")).toBeTruthy();

  const pre = view.container.querySelector<HTMLPreElement>(
    ".default-loro-document-serialized pre",
  );
  expect(pre?.querySelectorAll("mark")).toHaveLength(3);

  fireEvent.click(view.getByRole("button", { name: "Match case" }));
  expect(view.getByText("1 of 2")).toBeTruthy();

  fireEvent.keyDown(input, { key: "Escape" });
  expect(view.queryByLabelText("Find text")).toBeNull();
  expect(document.activeElement).toBe(pre);
});
