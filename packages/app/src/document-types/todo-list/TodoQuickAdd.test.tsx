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
      placeholder="Add an item…"
      submitLabel="Add item"
    />,
  );
  const input = view.getByRole("textbox", { name: "New item" });
  if (!(input instanceof HTMLInputElement)) throw new Error("expected input");
  const button = view.getByRole("button", { name: "Add item" });
  const submit = (text: string) => {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.click(button);
  };
  return { button, input, submit };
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

test("a landed add leaves the field empty and keeps focus in the input", async () => {
  const { button, input } = renderQuickAdd(() => Promise.resolve(true));
  fireEvent.change(input, { target: { value: "Buy milk" } });
  button.focus();
  await act(async () => {
    fireEvent.click(button);
  });
  expect(input.value).toBe("");
  expect(document.activeElement).toBe(input);
});

test("Escape clears draft text without bubbling to a parent listener", () => {
  let bubbledEscape = false;
  const onWindowKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") bubbledEscape = true;
  };
  window.addEventListener("keydown", onWindowKeyDown);
  try {
    const view = render(
      <TodoQuickAdd
        disabled={false}
        label="New item"
        onAdd={() => Promise.resolve(true)}
        placeholder="Add an item…"
        submitLabel="Add item"
      />,
    );
    const input = view.getByRole("textbox", {
      name: "New item",
    });
    if (!(input instanceof HTMLInputElement)) throw new Error("expected input");
    fireEvent.change(input, { target: { value: "Draft" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    expect(bubbledEscape).toBe(false);
  } finally {
    window.removeEventListener("keydown", onWindowKeyDown);
  }
});
