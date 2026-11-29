import { afterEach, expect, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { TodoQuickAdd } from "./TodoQuickAdd";

afterEach(() => cleanup());

function renderQuickAdd(onAdd: (text: string) => Promise<boolean>) {
  const view = render(
    <TodoQuickAdd
      disabled={false}
      label="New item"
      onAdd={onAdd}
      placeholder="Add an item"
      submitLabel="Add item"
    />,
  );
  const input = view.getByRole("textbox", { name: "New item" });
  if (!(input instanceof HTMLInputElement)) throw new Error("expected input");
  const submit = (text: string) => {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(view.getByRole("button", { name: "Add item" }));
  };
  return { input, submit };
}

test("a failed add puts the text back", async () => {
  const { input, submit } = renderQuickAdd(() => Promise.resolve(false));
  submit("  Buy milk ");
  expect(input.value).toBe("");
  await waitFor(() => expect(input.value).toBe("Buy milk"));
});

test("a failed add keeps whatever was typed since", async () => {
  let settle: (added: boolean) => void = () => undefined;
  const { input, submit } = renderQuickAdd(
    () =>
      new Promise<boolean>((resolve) => {
        settle = resolve;
      }),
  );
  submit("Buy milk");
  fireEvent.change(input, { target: { value: "Fix bike" } });
  await act(async () => settle(false));
  expect(input.value).toBe("Fix bike");
});

test("a landed add leaves the field empty", async () => {
  const { input, submit } = renderQuickAdd(() => Promise.resolve(true));
  await act(async () => submit("Buy milk"));
  expect(input.value).toBe("");
});
